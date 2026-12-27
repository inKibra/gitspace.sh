import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, DEVICE_SOCKET_PROTOCOL, RPC_DEVICE_HEADER, signDeviceInvite, signRpcRequest, type CloudProjectSummary, type CloudWorkspaceDefinition, type DeviceInvite } from '@gitspace/protocol';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { accountDirectoryMessageSchema, workspaceStatusMessageSchema, type AccountDirectoryMessage } from '@gitspace/protocol/account-directory';
import { http, HttpResponse } from 'msw';
import { UserProjectIndexDO, ProjectAuthorityDO } from '../src/project-authority.js';
import { DirectoryPublisher, type DirectorySource } from '../src/account-directory.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { AUTHORITY_MAX_STALE_MS } from '../src/account-state.js';
import { network } from './network.js';
import { tenantRootPrivateKey } from './setup.js';
import { persistPortableCheckpoint } from './portable-checkpoint-fixture.js';
import { actAs } from './principals.js';
import { delegatedClient } from './fixtures/delegated-client.js';

afterEach(() => vi.restoreAllMocks());

const timestamp = '2026-09-01T00:00:00.000Z';
const project: CloudProjectSummary = { id: 'directory-project', name: 'Directory', lifecycle: 'active', repositoryReference: null, baseBranch: 'main', revision: 1, remote: null, archivedAt: null, updatedAt: timestamp, role: null, source: null };
const workspace: CloudWorkspaceDefinition = { id: 'directory-space', projectId: project.id, kind: 'worktree', name: 'Directory space', branch: 'feature', phase: 'code', sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, revision: 1, remote: null, archivedAt: null, createdAt: timestamp, updatedAt: timestamp };
const none = { dependsOn: [], relatedTo: [], stackedOn: null };
const source: DirectorySource = { source: 'project', project, workspaces: [workspace], operations: [], relations: {} };
const machine = { id: 'machine-a', label: 'Machine A', state: 'online' as const, desiredState: 'online' as const, kind: 'physical' as const, provider: 'physical' as const, rpcEndpoint: '/rpc', notes: '', lifecycleRevision: 1, operationId: null, error: null };

async function browserDevice(rights: Partial<Pick<DeviceInvite, 'scope' | 'capabilities'>> = {}) {
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(41)) });
  const key = ed25519.utils.randomSecretKey();
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read'], canDelegate: true,
    issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL, ...rights }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: key });
  expect(await vault.enrollDevice({ invite, binding })).toMatchObject({ status: 'ok' });
  // Sockets carry the signed GET as a subprotocol; plain GETs (the browser's rejection probe) as a header.
  const request = (after?: number, upgrade = true) => {
    const path = `/v1/directory/events${after === undefined ? '' : `?after=${after}`}`;
    const auth = signRpcRequest({ deviceId: binding.deviceId, signingPrivateKey: key, method: 'GET', path, body: new Uint8Array() });
    return new Request(`${env.ACCOUNT_URL}${path}`, { headers: { origin: env.ACCOUNT_URL, ...(upgrade ? { upgrade: 'websocket', 'sec-websocket-protocol': `${DEVICE_SOCKET_PROTOCOL}${auth}` } : { [RPC_DEVICE_HEADER]: auth }) } });
  };
  return { vault, key, deviceId: binding.deviceId, request };
}

/** Attach before accept so the already-queued initial snapshot cannot be lost. */
function socketEvents(socket: WebSocket) {
  type Event = { type: 'message'; value: AccountDirectoryMessage } | { type: 'close'; code: number };
  const events: Event[] = [];
  const waiters: Array<(event: Event) => void> = [];
  const push = (event: Event) => { const waiter = waiters.shift(); if (waiter) waiter(event); else events.push(event); };
  socket.addEventListener('message', (event) => {
    const decoded: unknown = JSON.parse(String(event.data));
    // Status rows share the socket; these tests follow directory events.
    if (workspaceStatusMessageSchema.safeParse(decoded).success) return;
    push({ type: 'message', value: accountDirectoryMessageSchema.parse(decoded) });
  });
  socket.addEventListener('close', (event) => push({ type: 'close', code: event.code }));
  socket.accept();
  return { next: () => { const queued = events.shift(); return queued ? Promise.resolve(queued) : new Promise<Event>((resolve) => waiters.push(resolve)); } };
}

async function openDirectory(request: Request) {
  const response = await SELF.fetch(request);
  expect(response.status).toBe(101);
  expect(response.headers.get('sec-websocket-protocol')).toBe(request.headers.get('sec-websocket-protocol'));
  const socket = response.webSocket!;
  return { socket, events: socketEvents(socket) };
}

describe('account directory projection', () => {
  it('fences delayed hydration, duplicates and deleted workspace/project resurrection', async () => {
    const index = env.USER_PROJECTS.getByName('directory-ordering');
    await index.publishDirectory({ ...source, cursor: 2 });
    const before = await index.directorySnapshot();
    await index.publishDirectory({ ...source, cursor: 3, workspaces: [] });
    expect(await index.publishDirectory({ ...source, cursor: 2 })).toBe(false);
    expect(await index.publishDirectory({ ...source, cursor: 0 })).toBe(false);
    expect(await index.directorySnapshot()).toMatchObject({ workspaces: [], projectRevisions: { [project.id]: 3 } });
    expect(before.workspaces).toEqual([{ ...workspace, cloudRuntime: false, relations: none }]);
    await index.publishDirectory({ ...source, cursor: 4, project: { ...project, revision: 2, lifecycle: 'deleting' }, workspaces: [] });
    // Even an erroneously later source publication cannot bypass an account tombstone.
    await index.publishDirectory({ ...source, cursor: 5 });
    expect(await index.directorySnapshot()).toMatchObject({ projects: [], workspaces: [], placements: [], projectRevisions: {} });
    expect(await index.locateWorkspace(workspace.id, { principalId: env.ACCOUNT_ID, accountRole: 'owner' })).toBeNull();
  });

  it('keeps the place of a workspace a list sent before it does not name yet, and drops one the list before named', async () => {
    const index = env.USER_PROJECTS.getByName('directory-new-workspace'), owner = { principalId: env.ACCOUNT_ID, accountRole: 'owner' } as const;
    await index.publishDirectory({ ...source, cursor: 1 });
    await index.putWorkspaceLocation('made-just-now', project.id);
    await index.publishDirectory({ ...source, cursor: 2 });
    expect(await index.locateWorkspace('made-just-now', owner)).toBe(project.id);
    const listed = { ...source, cursor: 3, workspaces: [workspace, { ...workspace, id: 'made-just-now' }] };
    await index.publishDirectory(listed);
    await index.publishDirectory({ ...source, cursor: 4 });
    expect(await index.locateWorkspace('made-just-now', owner)).toBeNull();
    // A list that arrives after a newer one brings nothing back.
    expect(await index.publishDirectory(listed)).toBe(false);
    expect(await index.locateWorkspace('made-just-now', owner)).toBeNull();
    // One sent before a workspace was deleted and arriving after is put right by the next.
    await index.publishDirectory({ ...listed, cursor: 5 });
    await index.removeWorkspaceLocation('made-just-now');
    await index.publishDirectory({ ...listed, cursor: 6 });
    await index.publishDirectory({ ...source, cursor: 7 });
    expect(await index.locateWorkspace('made-just-now', owner)).toBeNull();
    expect(await index.locateWorkspace(workspace.id, owner)).toBe(project.id);
  });

  it('publishes a source entry after each change with a newer version, and a failed send heals on the next change', async () => {
    const receiver = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const sender = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${project.id}`);
    await runInDurableObject(sender, async (_instance, state) => {
      const unavailable = { ...env, USER_PROJECTS: { idFromName: (name: string) => name, get: () => ({ publishDirectory: async () => { throw new Error('Directory unavailable'); } }) } } as unknown as Env;
      const authority = new ProjectAuthorityDO(state, unavailable);
      await state.blockConcurrencyWhile(async () => {});
      await authority.bootstrap({ ...project, createdBy: machine.id });
    });
    expect(await receiver.list()).toEqual([]);
    await runInDurableObject(sender, async (_instance, state) => {
      const restarted = new ProjectAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      restarted.putWorkspace({ ...workspace, expectedRevision: 0 });
    });
    await expect.poll(() => receiver.directorySnapshot()).toMatchObject({ projects: [{ id: project.id }], workspaces: [{ id: workspace.id }] });
  });

  it('carries each workspace\'s relations; an entry stored before them is read again after a socket opens, and an authority still on older code never fails the socket', async () => {
    const device = await browserDevice();
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${project.id}`);
    const member = { ...workspace, id: 'directory-member', name: 'Directory member' };
    await authority.bootstrap({ ...project, createdBy: machine.id });
    await authority.putWorkspace({ ...workspace, expectedRevision: 0 });
    await authority.putWorkspace({ ...member, expectedRevision: 0 });
    expect(await authority.setWorkspaceRelations(member.id, { dependsOn: [], relatedTo: [], stackedOn: workspace.id })).toMatchObject({ status: 'ok' });
    const stacked = { ...none, stackedOn: workspace.id };
    await expect.poll(async () => (await index.directorySnapshot()).workspaces.find((entry) => entry.id === member.id)?.relations).toEqual(stacked);
    // Right after a deploy, an authority can still run code without the method the directory calls.
    const outdated = vi.spyOn(ProjectAuthorityDO.prototype, 'directoryPublication').mockImplementation(() => { throw new TypeError('The RPC receiver does not implement the method "directoryPublication".'); });
    // The directory restarts with an entry stored before entries carried relations.
    await runInDurableObject(index, async (_instance, state) => {
      state.storage.sql.exec("UPDATE directory_sources SET value_json=json_remove(value_json,'$.relations') WHERE source='project'");
      const restarted = new UserProjectIndexDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      const open = async () => {
        const response = await restarted.fetch(device.request());
        expect(response.status).toBe(101);
        return socketEvents(response.webSocket!);
      };
      const first = await open();
      expect(await first.next()).toMatchObject({ type: 'message', value: { type: 'directory', snapshot: { workspaces: expect.arrayContaining([expect.objectContaining({ id: member.id, relations: null })]) } } });
      await vi.waitFor(() => expect(outdated).toHaveBeenCalled());
      outdated.mockRestore();
      // The next socket reads the project again, and its slice reaches every socket.
      const second = await open();
      expect(await second.next()).toMatchObject({ type: 'message', value: { type: 'directory' } });
      let next = await second.next();
      while (next.type === 'message' && next.value.type !== 'directory.project') next = await second.next();
      expect(next).toMatchObject({ type: 'message', value: { type: 'directory.project', projectId: project.id, workspaces: expect.arrayContaining([expect.objectContaining({ id: member.id, relations: stacked })]) } });
    });
  });

  it('continues a source version from its retired outbox, so the directory keeps accepting it', async () => {
    await runInDurableObject(env.USER_PROJECTS.getByName('retired-outbox'), (_instance, state) => {
      state.storage.sql.exec('CREATE TABLE directory_outbox(singleton INTEGER PRIMARY KEY CHECK(singleton=1), cursor INTEGER NOT NULL, value_json TEXT, attempts INTEGER NOT NULL DEFAULT 0)');
      state.storage.sql.exec('INSERT INTO directory_outbox(singleton,cursor) VALUES(1,7)');
      const publisher = new DirectoryPublisher(state, env);
      expect(publisher.version()).toBe(7);
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name='directory_outbox'").toArray()).toEqual([]);
    });
  });

  it('exposes attachedMachineIds for cloud workspaces without adding legacy placements', async () => {
    const index = env.USER_PROJECTS.getByName('attached-machines-test');
    expect(await index.publishDirectory({ ...source, cursor: 1 })).toBe(true);
    expect(await index.publishDirectory({ source: 'fleet', cursor: 1, machines: [machine] })).toBe(true);
    expect(await index.publishDirectory({
      source: 'space', cursor: 1, state: null,
      runtime: RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: workspace.id }),
      attachedMachineIds: [machine.id],
    })).toBe(true);
    const snapshot = await index.directorySnapshot();
    expect(snapshot.placements).toEqual([]);
    expect(snapshot.workspaces).toEqual([
      expect.objectContaining({ id: workspace.id, cloudRuntime: true, attachedMachineIds: [machine.id] }),
    ]);
  });

  it('populates attachedMachineIds from FleetCatalog machineWorkspaces even before a space republishes', async () => {
    const index = env.USER_PROJECTS.getByName('fleet-attached-machines-test');
    expect(await index.publishDirectory({ ...source, cursor: 1 })).toBe(true);
    expect(await index.publishDirectory({ source: 'fleet', cursor: 1, machines: [machine], machineWorkspaces: { [workspace.id]: [machine.id] } })).toBe(true);
    const snapshot = await index.directorySnapshot();
    expect(snapshot.placements).toEqual([]);
    expect(snapshot.workspaces).toEqual([
      expect.objectContaining({ id: workspace.id, attachedMachineIds: [machine.id] }),
    ]);
  });

  it('lists the machines out of step with a workspace, and none for a workspace published before it said', async () => {
    const index = env.USER_PROJECTS.getByName('out-of-step-machines-test');
    const runtime = RuntimeIdentitySchema.parse({ projectId: project.id, workspaceId: workspace.id });
    const outOfStep = [{ machineId: machine.id, since: '2026-11-15T10:02:00.000Z', direction: 'receiving' as const, message: 'git apply: error: patch failed: prices.txt:1' }];
    await index.publishDirectory({ ...source, cursor: 1 });
    await index.publishDirectory({ source: 'space', cursor: 1, state: null, runtime, attachedMachineIds: [machine.id] });
    expect((await index.directorySnapshot()).workspaces[0]).not.toHaveProperty('outOfStep');
    await index.publishDirectory({ source: 'space', cursor: 2, state: null, runtime, attachedMachineIds: [machine.id], outOfStep });
    expect((await index.directorySnapshot()).workspaces[0]?.outOfStep).toEqual(outOfStep);
    await index.publishDirectory({ source: 'space', cursor: 3, state: null, runtime, attachedMachineIds: [machine.id], outOfStep: [] });
    expect((await index.directorySnapshot()).workspaces[0]).not.toHaveProperty('outOfStep');
  });
});

describe('directory WebSocket authentication', () => {
  it('binds the cursor and method to the signature, never reads a URL proof and rejects foreign origins before upgrade', async () => {
    const device = await browserDevice();
    expect((await SELF.fetch(device.request(0, false))).status).toBe(426);
    const path = '/v1/directory/events?after=0';
    const inUrl = signRpcRequest({ deviceId: device.deviceId, signingPrivateKey: device.key, method: 'GET', path, body: new Uint8Array() });
    const urlProof = await SELF.fetch(new Request(`${env.ACCOUNT_URL}${path}&auth=${encodeURIComponent(inUrl)}`, { headers: { origin: env.ACCOUNT_URL, upgrade: 'websocket' } }));
    expect(urlProof.status).toBe(400);
    const tampered = device.request(0, false);
    expect((await SELF.fetch(new Request(tampered.url.replace('after=0', 'after=1'), tampered))).status).toBe(401);
    const foreign = device.request();
    foreign.headers.set('origin', 'https://another.gitspace.sh');
    expect((await SELF.fetch(foreign)).status).toBe(403);
    const denied = await browserDevice({ capabilities: ['rpc.write'] });
    expect((await SELF.fetch(denied.request())).status).toBe(401);
    const scoped = await browserDevice({ scope: { kind: 'workspace', workspaceId: workspace.id } });
    expect((await SELF.fetch(scoped.request())).status).toBe(401);
  });

  it('diagnoses rejected browser upgrades through signed HTTP headers without relaxing WebSocket origin checks', async () => {
    const device = await browserDevice();
    const path = '/v1/directory/events?after=0';
    const diagnostic = () => new Request(`${env.ACCOUNT_URL}${path}`, { headers: {
      [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: device.deviceId, signingPrivateKey: device.key, method: 'GET', path, body: new Uint8Array() }),
    } });
    expect((await SELF.fetch(diagnostic())).status).toBe(426);
    const missingOrigin = device.request();
    missingOrigin.headers.delete('origin');
    expect((await SELF.fetch(missingOrigin)).status).toBe(403);
    await device.vault.revokeDeviceGrant(device.deviceId);
    const rejected = await SELF.fetch(diagnostic());
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toMatchObject({ error: { code: 'RPC_DEVICE_UNKNOWN' } });
  });

  it('rechecks a delegated user device grant chain when an issuer is revoked', async () => {
    const parent = await browserDevice();
    const client = await delegatedClient(parent.vault, { userId: env.ACCOUNT_ID, deviceId: parent.deviceId, key: parent.key }, { label: 'Client' });
    const path = '/v1/directory/events';
    const auth = signRpcRequest({ deviceId: client.deviceId, signingPrivateKey: client.key, method: 'GET', path, body: new Uint8Array() });
    const opened = await openDirectory(new Request(`${env.ACCOUNT_URL}${path}`, { headers: { origin: env.ACCOUNT_URL, upgrade: 'websocket', 'sec-websocket-protocol': `${DEVICE_SOCKET_PROTOCOL}${auth}` } }));
    await opened.events.next();
    await parent.vault.revokeDeviceGrant(parent.deviceId);
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).publishDirectory({ ...source, cursor: 1 });
    expect(await opened.events.next()).toEqual({ type: 'close', code: 4401 });
  });

  it('sends the whole directory when a socket opens, then only the slice that changed', async () => {
    const device = await browserDevice();
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const opened = await openDirectory(device.request());
    expect(await opened.events.next()).toMatchObject({ type: 'message', value: { type: 'directory', snapshot: { projects: [], workspaces: [] } } });
    await index.publishDirectory({ ...source, cursor: 1 });
    const messages = [await opened.events.next(), await opened.events.next()];
    expect(messages).toEqual(expect.arrayContaining([
      { type: 'message', value: { type: 'directory.projects', projects: [{ ...project, repositories: [{ id: 'origin', url: null, path: '.', baseBranch: 'main' }], updatedAt: expect.any(String), viewerRole: expect.objectContaining({ id: 'lead' }) }] } },
      { type: 'message', value: { type: 'directory.project', projectId: project.id, revision: 1, workspaces: [{ ...workspace, cloudRuntime: false, relations: none }], placements: [], operations: [] } },
    ]));
    await index.publishDirectory({ ...source, cursor: 2, workspaces: [] });
    // The project list did not change: only the project's slice is sent.
    expect(await opened.events.next()).toEqual({ type: 'message', value: { type: 'directory.project', projectId: project.id, revision: 2, workspaces: [], placements: [], operations: [] } });
    opened.socket.close(1000, 'done');
  });

  it('reaches an open socket after the object restarts, then closes it when its device is revoked', async () => {
    const device = await browserDevice();
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const opened = await openDirectory(device.request());
    await opened.events.next();
    await runInDurableObject(index, async (_instance, state) => {
      const restarted = new UserProjectIndexDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      restarted.publishDirectory({ ...source, cursor: 1 });
    });
    expect(await opened.events.next()).toMatchObject({ type: 'message', value: { type: expect.stringMatching(/^directory\./) } });
    await device.vault.revokeDeviceGrant(device.deviceId);
    await index.publishDirectory({ ...source, cursor: 2, workspaces: [] });
    let next = await opened.events.next();
    while (next.type === 'message') next = await opened.events.next();
    expect(next).toEqual({ type: 'close', code: 4401 });
    expect(await (await SELF.fetch(device.request(undefined, false))).json()).toMatchObject({ error: { code: 'RPC_DEVICE_UNKNOWN' } });
  });

  it('survives bounded authority outages after wake, then fails closed before disclosing an expired change', async () => {
    const device = await browserDevice();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const opened = await openDirectory(device.request());
    await opened.events.next();
    network.use(http.get(`${env.PLATFORM_URL}/__platform/tenants/${env.TENANT_ID}/state`, () => new HttpResponse(null, { status: 503 })));
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).publishDirectory({ ...source, cursor: 1 });
    expect(await opened.events.next()).toMatchObject({ type: 'message', value: { type: expect.stringMatching(/^directory\./) } });
    await opened.events.next();
    clock.mockReturnValue(now + AUTHORITY_MAX_STALE_MS + 1);
    // The next refresh carries the lapsed platform observation.
    invalidateDeviceAuthority();
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).publishDirectory({ ...source, cursor: 2, workspaces: [] });
    expect(await opened.events.next()).toEqual({ type: 'close', code: 1013 });
  });
});

describe('directory visibility', () => {
  const other: CloudProjectSummary = { ...project, id: 'directory-other', name: 'Other' };
  const otherSource: DirectorySource = { source: 'project', project: other, workspaces: [{ ...workspace, id: 'other-space', projectId: other.id }], operations: [], relations: {} };

  it('a Member\'s socket holds and is sent only their projects, the team\'s machines and their own, and is told when they leave one; an Admin sees the others by name and member count, and every machine', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.publishDirectory({ ...source, cursor: 1 });
    await index.publishDirectory({ ...otherSource, cursor: 1 });
    const own = { ...machine, id: 'machine-robin', owner: 'robin-meadowlark' };
    const theirs = { ...machine, id: 'machine-ada', owner: 'ada-quillfeather' };
    await index.publishDirectory({ source: 'fleet', cursor: 1, machines: [machine, own, theirs] });
    await index.putProjectMember({ projectId: project.id, principalId: 'robin-meadowlark', roleId: 'contributor', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const owner = await browserDevice();
    const member = await browserDevice();
    await actAs(member.deviceId, 'robin-meadowlark', 'member');
    const admin = await browserDevice();
    await actAs(admin.deviceId, 'ada-quillfeather', 'admin');
    const every = [{ id: machine.id }, { id: own.id }, { id: theirs.id }];

    const ownerSocket = await openDirectory(owner.request());
    expect(await ownerSocket.events.next()).toMatchObject({ type: 'message', value: { type: 'directory', snapshot: { projects: [{ id: project.id }, { id: other.id }], machines: every } } });
    const memberSocket = await openDirectory(member.request());
    const memberOpened = await memberSocket.events.next();
    expect(memberOpened).toMatchObject({ type: 'message', value: { type: 'directory', snapshot: { projects: [{ id: project.id }], workspaces: [{ id: workspace.id }], machines: [{ id: machine.id }, { id: own.id }], projectRevisions: { [project.id]: 1 } } } });
    expect(JSON.stringify(memberOpened)).not.toContain(other.id);
    expect(JSON.stringify(memberOpened)).not.toContain(theirs.id);
    const adminSocket = await openDirectory(admin.request());
    expect(await adminSocket.events.next()).toMatchObject({ type: 'message', value: { type: 'directory', snapshot: {
      projects: [], workspaces: [], machines: every, joinable: [{ projectId: project.id, name: 'Directory', memberCount: 1 }, { projectId: other.id, name: 'Other', memberCount: 0 }],
    } } });

    // A change in a project the Member is not in reaches the Owner only; the Member's next slice is their project's.
    await index.publishDirectory({ ...otherSource, cursor: 2, workspaces: [] });
    expect(await ownerSocket.events.next()).toEqual({ type: 'message', value: { type: 'directory.project', projectId: other.id, revision: 2, workspaces: [], placements: [], operations: [] } });
    await index.publishDirectory({ ...source, cursor: 2, workspaces: [] });
    expect(await memberSocket.events.next()).toEqual({ type: 'message', value: { type: 'directory.project', projectId: project.id, revision: 2, workspaces: [], placements: [], operations: [] } });

    await index.removeProjectMember(project.id, 'robin-meadowlark');
    expect(await memberSocket.events.next()).toEqual({ type: 'message', value: { type: 'directory.project', projectId: project.id, revision: null, workspaces: [], placements: [], operations: [] } });
    let next = await memberSocket.events.next();
    while (next.type === 'message' && next.value.type !== 'directory') next = await memberSocket.events.next();
    expect(next).toMatchObject({ type: 'message', value: { type: 'directory', snapshot: { projects: [], workspaces: [], projectRevisions: {} } } });
    let joinable = await adminSocket.events.next();
    while (joinable.type === 'message' && joinable.value.type !== 'directory.projects') joinable = await adminSocket.events.next();
    expect(joinable).toMatchObject({ type: 'message', value: { type: 'directory.projects', projects: [], joinable: [{ projectId: project.id, memberCount: 0 }, { projectId: other.id, memberCount: 0 }] } });
  });

  it('each directory project carries the viewer\'s project role there, Lead for an Owner, and an edit to the role reaches its members', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.publishDirectory({ ...source, cursor: 1 });
    await index.putProjectMember({ projectId: project.id, principalId: 'robin-meadowlark', roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const owner = await browserDevice();
    const member = await browserDevice();
    await actAs(member.deviceId, 'robin-meadowlark', 'member');
    const ownerSocket = await openDirectory(owner.request());
    expect(await ownerSocket.events.next()).toMatchObject({ type: 'message', value: { type: 'directory', snapshot: { projects: [{ id: project.id, viewerRole: { id: 'lead', name: 'Lead', allowed: expect.arrayContaining(['workspace.claim', 'workspace.assign']) } }] } } });
    const memberSocket = await openDirectory(member.request());
    const opened = await memberSocket.events.next();
    expect(opened).toMatchObject({ type: 'message', value: { type: 'directory', snapshot: { projects: [{ id: project.id, viewerRole: { id: 'viewer', name: 'Viewer', allowed: ['workspace.ask', 'chatter.post'] } }] } } });

    await index.updateProjectRole({ roleId: 'viewer', name: 'Viewer', description: 'Reads and claims', allowed: ['workspace.ask', 'workspace.claim'] });
    let next = await memberSocket.events.next();
    while (next.type === 'message' && next.value.type !== 'directory.projects') next = await memberSocket.events.next();
    expect(next).toMatchObject({ type: 'message', value: { type: 'directory.projects', projects: [{ id: project.id, viewerRole: { id: 'viewer', allowed: ['workspace.ask', 'workspace.claim'] } }] } });
  });

  it('a workspace that has not reported a status reaches the tabs with its holders when claimed, and without them when let go', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.publishDirectory({ ...source, cursor: 1 });
    const owner = await browserDevice();
    const opened = await openDirectory(owner.request());
    // Status rows share the socket; the events helper skips them, so they are collected here.
    const rows: unknown[] = [];
    opened.socket.addEventListener('message', (event) => {
      const decoded: unknown = JSON.parse(String(event.data));
      const parsed = workspaceStatusMessageSchema.safeParse(decoded);
      if (parsed.success && parsed.data.type === 'status') rows.push(decoded);
    });
    await opened.events.next();
    await index.claimHandle({ workspaceId: workspace.id, principalId: 'robin-meadowlark', via: 'claim' });
    await vi.waitFor(() => expect(rows).toEqual([expect.objectContaining({ workspaceId: workspace.id, status: expect.objectContaining({ primaryColor: 'dim' }), holders: ['robin-meadowlark'] })]));
    await index.releaseHandle({ workspaceId: workspace.id, principalId: 'robin-meadowlark' });
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(rows[1]).toMatchObject({ type: 'status', workspaceId: workspace.id, status: { primaryColor: 'dim' } });
    expect(rows[1]).not.toHaveProperty('holders');
  });

  it('closes a socket whose person\'s account role changed, so it reopens under what they may now see', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    const admin = await browserDevice();
    await actAs(admin.deviceId, 'ada-quillfeather', 'admin');
    const opened = await openDirectory(admin.request());
    await opened.events.next();
    await runInDurableObject(admin.vault, (_instance, state) => { state.storage.sql.exec("UPDATE principals SET account_role='member' WHERE principal_id='ada-quillfeather'"); });
    invalidateDeviceAuthority();
    await index.publishDirectory({ source: 'fleet', cursor: 1, machines: [machine] });
    expect(await opened.events.next()).toEqual({ type: 'close', code: 1012 });
  });
});
