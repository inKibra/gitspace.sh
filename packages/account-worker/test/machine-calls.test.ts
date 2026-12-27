// A person's call to a machine, followed from their signed request to the machine's own handlers.
import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  createDeviceBinding, createRelayAuthorization, credentialProtocolBase64, decodeTunnelChunk, encodeTunnelChunk, RELAY_HEARTBEAT_MODE, RELAY_PROTOCOL_VERSION, signDeviceInvite,
  signRpcRequest, tunnelRequestMessageSchema, type VerifiedDevice,
} from '@gitspace/protocol';
import { signCredentialAuthorityGrant } from '@gitspace/protocol/credential-vault';
import { RuntimeAttachmentSchema } from '@gitspace/protocol-runtime';
import { parse, stringify } from 'devalue';
import { expect, it, vi } from 'vitest';
import { computer } from './machines.js';
import { createGitSpaceRpcHandler, createSignedRpcHandler } from './machine-rpc.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';

// Both load Bun's own modules; a terminal is opened by the machine this test stands in for.
vi.mock('../../account-machine/src/deployment-launcher.ts', () => ({ DeploymentLaunchError: class extends Error {} }));
vi.mock('../../account-machine/src/workspace-hub.ts', () => ({ WorkspaceHubSpaceUnavailable: class extends Error {}, WorkspaceHubTerminalUnavailable: class extends Error {} }));

const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const devices = new Map<string, VerifiedDevice>();

/** A computer enrolled in the team, and the headers its key signs a request for `target` with. */
async function enroll(machineId: string, owner: string | null) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const publicKey = credentialProtocolBase64.encode(ed25519.getPublicKey(key));
  const grant = signCredentialAuthorityGrant({ version: 1, userId: env.ACCOUNT_ID, machineId, signingPublicKey: publicKey, exchangePublicKey: publicKey, capabilities: ['storage.access', 'space.control'], generation: 1 }, tenantRootPrivateKey);
  await vault.registerDevice(grant);
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({ ...computer(machineId, owner), rpcEndpoint: `${env.RELAY_URL}/tunnel/${machineId}/rpc` });
  const encoded = btoa(JSON.stringify(grant)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
  return (target: string) => ({ authorization: createRelayAuthorization(key, target), 'x-gitspace-machine-grant': encoded });
}

/** A Lead of `projectId` at their browser: what a call answers at `target`, and a terminal asked for there. */
async function lead(name: string, projectId: string) {
  const key = crypto.getRandomValues(new Uint8Array(32)), signingPublicKey = ed25519.getPublicKey(key);
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const deviceId = crypto.randomUUID();
  const enrolled = await vault.enrollDevice({ invite, binding: createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId, signingPublicKey: credentialProtocolBase64.encode(signingPublicKey), label: name, boundAt: Date.now(), signingPrivateKey: key }) });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  await actAs(deviceId, name, 'member');
  await index.putProjectMember({ projectId, principalId: name, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  devices.set(deviceId, { deviceId, kind: 'browser', label: name, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, signingPublicKey, generation: 1, boundAt: Date.now(), expiresAt: null });
  const call = (target: string, path: string, input: unknown, headers: Record<string, string> = {}) => {
    const body = new TextEncoder().encode(stringify({ v: 1, path, input }));
    return exports.default.fetch(new Request(new URL(target, env.ACCOUNT_URL), { method: 'POST', body, headers: {
      ...headers, 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signRpcRequest({ deviceId, signingPrivateKey: key, method: 'POST', path: target, body }),
    } }));
  };
  return { deviceId, call, openTerminal: (target: string, spaceId: string, headers?: Record<string, string>) => call(target, 'terminals.create', { spaceId, machineId: 'oven-mac' }, headers) };
}

async function project(projectId: string, spaceId: string) {
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: projectId, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index.put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.putWorkspace({ id: spaceId, projectId, kind: 'worktree', name: 'Timers', branch: 'timers', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index.putWorkspaceLocation(spaceId, projectId);
}

it('lets only people in a project open terminals and copy its repository on a team machine, at any address', async () => {
  await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  await project('oven-ops', 'timers');
  await project('storefront', 'window');
  const signMachine = await enroll('oven-mac', null);
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:timers`), place = { projectId: 'oven-ops', workspaceId: 'timers' };
  await space.runtimeSnapshot(place);
  const attachment = RuntimeAttachmentSchema.parse({
    ...place, attachmentId: 'timers-here', machineId: 'oven-mac', generation: 1, role: 'cache', state: 'ready', checkout: { kind: 'shared', branch: 'timers' }, capabilities: [],
    updatedAt: new Date().toISOString(), online: true,
  });
  await runInDurableObject(space, (_instance, state) => {
    state.storage.sql.exec('INSERT INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', attachment.attachmentId, JSON.stringify(attachment), 'fixture');
  });

  // The machine: what the relay carries to it is answered by its own signature check and router.
  const opened: Array<{ spaceId: string; deviceId: string | null }> = [];
  const router = createGitSpaceRpcHandler({ machineId: 'oven-mac', terminals: { createShell: async (spaceId, deviceId) => {
    opened.push({ spaceId, deviceId });
    return { spaceId, name: 'shell', id: 'shell', kind: 'user', state: 'running', machineId: 'oven-mac', owner: null, command: 'bash', cwd: '/', createdAt: new Date(), exitCode: null };
  } } });
  const answer = createSignedRpcHandler({ handler: router.handler, procedureKind: router.procedureKind, lookupDevice: async deviceId => devices.get(deviceId) ?? null, workspaceProject: () => null });
  const target = `/ws?role=machine&id=oven-mac&heartbeat=${RELAY_HEARTBEAT_MODE}`;
  const socket = (await exports.default.fetch(new Request(`https://relay.test${target}`, { headers: { upgrade: 'websocket', ...signMachine(target) } }))).webSocket;
  if (!socket) throw new Error('Expected relay WebSocket');
  socket.accept();
  const calls = new Map<string, { path: string; headers: Array<[string, string]>; body: Uint8Array<ArrayBuffer>[] }>();
  socket.addEventListener('message', async event => {
    const message = tunnelRequestMessageSchema.parse(JSON.parse(String(event.data)));
    if (message.type === 'tunnel.request.start') calls.set(message.requestId, { path: message.path, headers: message.headers, body: [] });
    if (message.type === 'tunnel.request.chunk') calls.get(message.requestId)?.body.push(Uint8Array.from(decodeTunnelChunk(message.data)));
    const call = message.type === 'tunnel.request.end' ? calls.get(message.requestId) : undefined;
    if (!call) return;
    const response = await answer(new Request(`http://127.0.0.1${call.path}`, { method: 'POST', headers: call.headers, body: new Blob(call.body) }));
    const { requestId } = message;
    socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.start', requestId, status: response.status, headers: [...response.headers] }));
    socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.chunk', requestId, data: encodeTunnelChunk(new Uint8Array(await response.arrayBuffer())) }));
    socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.end', requestId }));
  });

  try {
    const mina = await lead('mina', 'oven-ops'), theo = await lead('theo', 'storefront');
    const signTheosMac = await enroll('theo-mac', 'theo');
    const tunnel = '/tunnel/oven-mac/rpc';
    expect((await theo.openTerminal('/rpc', 'timers')).status).toBe(403);
    expect((await theo.openTerminal(tunnel, 'timers')).status).toBe(403);
    // Nor with a computer of their own signing for the request as well.
    expect((await theo.openTerminal(tunnel, 'timers', signTheosMac(tunnel))).status).toBe(403);
    expect((await theo.openTerminal(`/__sandbox/${env.ACCOUNT_ID}/sandbox-oven/rpc`, 'timers')).status).toBe(404);
    expect(opened).toEqual([]);

    // The machine of this test copies nothing, and says so to whoever may ask it.
    const here = { projectId: 'oven-ops', machineId: 'oven-mac' };
    for (const [path, input] of [['project.seed', here], ['project.seedOperation', { ...here, operationId: 'copy' }], ['project.remote.branches', { ...here, branches: ['main'] }]] as const) {
      const refused = await theo.call('/rpc', path, input);
      expect(refused.status, path).toBe(403);
      expect(await refused.json(), path).toMatchObject({ error: { code: 'NOT_IN_PROJECT' } });
      expect(await (await mina.call('/rpc', path, input)).text(), path).toContain('This machine cannot');
    }

    // Holding the workspace, as `/rpc` asks of whoever opens a terminal.
    await index.claimHandle({ workspaceId: 'timers', principalId: 'mina', via: 'claim' });
    const terminal = await mina.openTerminal('/rpc', 'timers');
    expect(parse(await terminal.text())).toMatchObject({ status: 'ok', value: { name: 'shell', spaceId: 'timers', machineId: 'oven-mac' } });
    expect(opened).toEqual([{ spaceId: 'timers', deviceId: mina.deviceId }]);

    await index.removeProjectMember('oven-ops', 'mina');
    expect((await mina.openTerminal('/rpc', 'timers')).status).toBe(403);
    expect(opened).toHaveLength(1);
  } finally { socket.close(1000, 'done'); }
});
