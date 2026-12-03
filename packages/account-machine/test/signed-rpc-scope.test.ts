import { expect, it } from 'bun:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { parse, stringify } from 'devalue';
import { createSignedRpcFetch, RPC_DEVICE_HEADER, signRpcRequest, type DeviceCapability, type DeviceScope, type VerifiedDevice } from '@gitspace/protocol';
import { createRoutedTransport } from '@gitspace/protocol/routed-transport';
import { createSignedRpcHandler } from '../src/signed-rpc.js';


it('authorizes environment mutations against the scope being changed, not just the selected workspace', async () => {
  const key = ed25519.utils.randomSecretKey();
  const id = crypto.randomUUID();
  let scope: DeviceScope = { kind: 'workspace', workspaceId: 'own' };
  const handler = createSignedRpcHandler({
    handler: async () => new Response(null, { status: 204 }),
    lookupDevice: async () => ({ deviceId: id, kind: 'client', label: 'scoped', scope, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, signingPublicKey: ed25519.getPublicKey(key), generation: 1, boundAt: Date.now(), expiresAt: null } satisfies VerifiedDevice),
    procedureKind: path => path === 'space.view' ? 'query' : 'mutation',
    workspaceProject: workspace => workspace === 'own' ? 'project-a' : 'project-b',
  });
  const invoke = async (path: string, input: Record<string, unknown>) => {
    const body = new TextEncoder().encode(stringify({ v: 1, path, input }));
    return handler(new Request('https://machine.test/rpc', { method: 'POST', body, headers: { [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: id, method: 'POST', path: '/rpc', body, signingPrivateKey: key }) } }));
  };
  expect((await invoke('environment.putValue', { spaceId: 'own', scope: 'workspace', name: 'X', value: 'one' })).status).toBe(204);
  expect((await invoke('environment.putValue', { spaceId: 'own', scope: 'global', name: 'X', value: 'one' })).status).toBe(403);
  expect((await invoke('environment.approve', { spaceId: 'own', scope: 'project', executionHash: 'hash' })).status).toBe(403);
  expect((await invoke('environment.cancelRun', { spaceId: 'own', runId: 'checks-a' })).status).toBe(403);
  expect((await invoke('environment.cancelRun', { spaceId: 'foreign', runId: 'checks-b' })).status).toBe(403);
  scope = { kind: 'project', projectId: 'project-a' };
  expect((await invoke('environment.putValue', { spaceId: 'own', scope: 'project', name: 'X', value: 'one' })).status).toBe(204);
  expect((await invoke('space.view', { projectId: 'project-a', workspaceId: 'foreign' })).status).toBe(403);
  // Several projects reach exactly their workspaces, never another project's or the account's.
  scope = { kind: 'projects', projectIds: ['project-a', 'project-c'] };
  expect((await invoke('environment.putValue', { spaceId: 'own', scope: 'project', name: 'X', value: 'one' })).status).toBe(204);
  expect((await invoke('environment.putValue', { spaceId: 'own', scope: 'workspace', name: 'X', value: 'one' })).status).toBe(204);
  expect((await invoke('environment.putValue', { spaceId: 'foreign', scope: 'workspace', name: 'X', value: 'one' })).status).toBe(403);
  expect((await invoke('environment.putValue', { spaceId: 'own', scope: 'global', name: 'X', value: 'one' })).status).toBe(403);
  scope = { kind: 'user' };
  expect((await invoke('environment.putValue', { spaceId: 'own', scope: 'global', name: 'X', value: 'one' })).status).toBe(204);
});

it('requires fleet and deployment control before dispatching sandbox creation with an explicit image', async () => {
  const key = ed25519.utils.randomSecretKey();
  const id = crypto.randomUUID();
  let capabilities: DeviceCapability[] = ['fleet.control'];
  let scope: DeviceScope = { kind: 'user' };
  const handler = createSignedRpcHandler({
    handler: async () => new Response(null, { status: 204 }),
    lookupDevice: async () => ({ deviceId: id, kind: 'client', label: 'fleet operator', scope, capabilities, canDelegate: false, signingPublicKey: ed25519.getPublicKey(key), generation: 1, boundAt: Date.now(), expiresAt: null } satisfies VerifiedDevice),
    procedureKind: path => path === 'machine.createSandbox' ? 'mutation' : null,
    workspaceProject: () => null,
  });
  const invoke = async (inputs: Record<string, unknown>[]) => {
    const batch = inputs.map((input, position) => ({ v: 1, id: String(position), path: 'machine.createSandbox', input }));
    const body = new TextEncoder().encode(stringify(inputs.length === 1 ? { v: 1, path: 'machine.createSandbox', input: inputs[0] } : { v: 1, batch }));
    return handler(new Request('https://machine.test/rpc', { method: 'POST', body, headers: { [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: id, method: 'POST', path: '/rpc', body, signingPrivateKey: key }) } }));
  };
  const custom = { image: { kind: 'custom', image: `ghcr.io/tenant/custom@sha256:${'a'.repeat(64)}` } };
  const platform = { image: { kind: 'platform-default' } };
  expect((await invoke([custom])).status).toBe(403);
  expect((await invoke([platform])).status).toBe(403);
  expect((await invoke([{}, custom])).status).toBe(403);
  expect((await invoke([{}])).status).toBe(204);
  capabilities = ['deployment.control'];
  expect((await invoke([custom])).status).toBe(403);
  capabilities = ['fleet.control', 'deployment.control'];
  expect((await invoke([custom])).status).toBe(204);
  expect((await invoke([platform])).status).toBe(204);
  scope = { kind: 'project', projectId: 'project-a' };
  expect((await invoke([custom])).status).toBe(403);
  expect((await invoke([{}])).status).toBe(403);
});

it('verifies a procedure-tagged batch the account forwards to the named machine without its query', async () => {
  const key = ed25519.utils.randomSecretKey();
  const id = crypto.randomUUID();
  const handler = createSignedRpcHandler({
    handler: async () => new Response(null, { status: 204 }),
    lookupDevice: async () => ({ deviceId: id, kind: 'client', label: 'reader', scope: { kind: 'user' }, capabilities: ['rpc.read'], canDelegate: false, signingPublicKey: ed25519.getPublicKey(key), generation: 1, boundAt: Date.now(), expiresAt: null } satisfies VerifiedDevice),
    procedureKind: () => 'query',
    workspaceProject: () => 'project-a',
  });
  const signedTargets: string[] = [];
  // Like the account Worker: the untouched signed body goes to the named machine's
  // endpoint, and the target the client signed travels in a header.
  const forward = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set('x-gitspace-signed-target', `${target.pathname}${target.search}`);
    signedTargets.push(`${target.pathname}${target.search}`);
    return handler(new Request('http://127.0.0.1:8081/rpc', { method: request.method, headers, body: await request.arrayBuffer() }));
  };
  const transport = createRoutedTransport({ homeUrl: 'https://tenant.gitspace.sh/rpc', fetch: createSignedRpcFetch({ deviceId: id, signingPrivateKey: key, fetch: forward as typeof fetch }) });
  const outcome = await transport.request({ v: 1, path: 'terminals.list', input: { machineId: 'machine-a', spaceId: 'workspace-a', expectedGeneration: 1 } });
  expect(signedTargets).toEqual(['/rpc?p=terminals.list']);
  expect(outcome).toMatchObject({ ok: true, response: { status: 204 } });
});

it('accepts signatures within 60 seconds of the machine clock and asks the signer to re-sign beyond it', async () => {
  const key = ed25519.utils.randomSecretKey();
  const id = crypto.randomUUID();
  const handler = createSignedRpcHandler({
    handler: async () => new Response(null, { status: 204 }),
    lookupDevice: async () => ({ deviceId: id, kind: 'client', label: 'clock', scope: { kind: 'user' }, capabilities: ['rpc.read'], canDelegate: false, signingPublicKey: ed25519.getPublicKey(key), generation: 1, boundAt: Date.now(), expiresAt: null } satisfies VerifiedDevice),
    procedureKind: () => 'query',
    workspaceProject: () => null,
  });
  const invoke = async (skewMs: number, signer = key) => {
    const body = new TextEncoder().encode(stringify({ v: 1, path: 'space.view', input: {} }));
    return handler(new Request('https://machine.test/rpc', { method: 'POST', body, headers: { [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: id, method: 'POST', path: '/rpc', body, signingPrivateKey: signer, timestamp: Date.now() + skewMs }) } }));
  };
  expect((await invoke(-55_000)).status).toBe(204);
  expect((await invoke(55_000)).status).toBe(204);
  const late = await invoke(-65_000);
  expect(late.status).toBe(401);
  expect(await late.json()).toMatchObject({ error: { code: 'REQUEST_EXPIRED' } });
  // Only a valid signature learns that its clock is off.
  expect(await (await invoke(-65_000, ed25519.utils.randomSecretKey())).json()).toMatchObject({ error: { code: 'RPC_SIGNATURE_INVALID' } });
});

it('hands the handler only the calls it checked: a decoy call hiding a batch, or a path with a batch, is refused', async () => {
  const key = ed25519.utils.randomSecretKey();
  const id = crypto.randomUUID();
  const handled: unknown[] = [];
  const handler = createSignedRpcHandler({
    handler: async (request) => {
      handled.push(parse(await request.text()));
      return new Response(null, { status: 204 });
    },
    lookupDevice: async () => ({ deviceId: id, kind: 'client', label: 'reader', scope: { kind: 'user' }, capabilities: ['rpc.read'], canDelegate: false, signingPublicKey: ed25519.getPublicKey(key), generation: 1, boundAt: Date.now(), expiresAt: null } satisfies VerifiedDevice),
    procedureKind: path => path === 'space.view' ? 'query' : 'mutation',
    workspaceProject: () => null,
  });
  const invoke = async (envelope: unknown) => {
    const body = new TextEncoder().encode(stringify(envelope));
    return handler(new Request('https://machine.test/rpc', { method: 'POST', body, headers: { [RPC_DEVICE_HEADER]: signRpcRequest({ deviceId: id, method: 'POST', path: '/rpc', body, signingPrivateKey: key }) } }));
  };
  const write = { v: 1, id: '1', path: 'environment.putValue', input: { spaceId: 'own', scope: 'global', name: 'X', value: 'one' } };
  // result-rpc reads a body whose `input` its wire codec refuses (a boxed string) as a batch.
  expect((await invoke({ v: 1, path: 'space.view', input: new String('x'), batch: [write] })).status).toBe(400);
  expect((await invoke({ v: 1, path: 'space.view', input: { projectId: 'a', workspaceId: null }, batch: [write] })).status).toBe(400);
  expect((await invoke({ v: 1, batch: [write] })).status).toBe(403);
  expect(handled).toEqual([]);
  expect((await invoke({ v: 1, path: 'space.view', input: { projectId: 'a', workspaceId: null } })).status).toBe(204);
  expect(handled).toEqual([{ v: 1, path: 'space.view', input: { projectId: 'a', workspaceId: null } }]);
});
