import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { claimMcpHostCall, mcpHostFor } from '../src/runtime-services.js';
import { FleetCatalogDO } from '../src/fleet-catalog.js';
import { UserRelayDO } from '../src/index.js';
import { listComputers } from './machines.js';
import { afterEach, expect, test, vi } from 'vitest';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { credentialProtocolBase64, type McpHeaderBinding } from '@gitspace/protocol';
import { principalObject } from '../src/account-objects.js';
import { CredentialVaultDO } from '../src/application.js';
import { createCloudRuntimeMcp, type McpHost } from '../src/runtime-mcp.js';
import { MCP_HOST_FEATURE } from '@gitspace/protocol/deployment';
import type { RuntimeMcpHostCall } from '@gitspace/protocol-runtime/machine-controls';
import { RuntimeProjectIdSchema, RuntimeWorkspaceIdSchema } from '@gitspace/protocol-runtime';
import { z } from 'zod';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import type { ActingPerson } from '../src/acting-person.js';

afterEach(() => { vi.restoreAllMocks(); });

const URL_ = 'https://orchard-tools.example/mcp';

/** A server whose `pick` answers `picked` and the `x-orchard-key` header it was called with, served in-process for
 * every request to `URL_`. */
function serveTools() {
  let key: string | null = null;
  const handler = createMcpHandler(() => {
    const server = new Server({ name: 'orchard', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'pick', inputSchema: { type: 'object', properties: {} } }] }));
    server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: key === null ? 'picked' : `picked with ${key}` }] }));
    return server;
  });
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const request = new Request(input, init);
    key = request.headers.get('x-orchard-key');
    return request.url.startsWith(URL_) ? handler.fetch(request) : real(request);
  });
}

/** A connection to `url`, the team's or `owner`'s own, granted to the project's workspaces, sending `headers`. */
async function connect(projectId: string, owner: string, label: string, url = URL_, headers: McpHeaderBinding[] = []) {
  const connectionId = `${label.toLowerCase()}-${crypto.randomUUID()}`;
  const principalId = owner === 'team' ? env.ACCOUNT_ID : owner;
  await principalObject(env.USER_MCP_CONNECTIONS, principalId).create(principalId, owner === 'team' ? 'team' : 'personal', { id: connectionId, label, enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url, headers }, timeoutMs: 5_000 });
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putMcpGrant({ connectionId, enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0, createdBy: env.ACCOUNT_ID });
  return connectionId;
}

/** A workspace with the team's Orchard connection granted to it, and the team's connections. */
async function granted() {
  serveTools();
  const projectId = RuntimeProjectIdSchema.parse(crypto.randomUUID()), workspaceId = RuntimeWorkspaceIdSchema.parse(crypto.randomUUID());
  const vaultKey = credentialProtocolBase64.encode(new Uint8Array(32).fill(5));
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey });
  await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey });
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'Orchard', repositoryReference: null, baseBranch: 'main', createdBy: 'user' });
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'pick', branch: 'main', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putWorkspaceLocation(workspaceId, projectId);
  const connectionId = await connect(projectId, 'team', 'Orchard');
  return { projectId, workspaceId, connectionId, connections: principalObject(env.USER_MCP_CONNECTIONS, env.ACCOUNT_ID) };
}

/** A turn started by `principalId`. */
const startedBy = (principalId: string, via: string | null = null): ActingPerson => ({ principalId, via, deviceId: null, turnId: `turn-${crypto.randomUUID()}`, system: false });

/** The account audit log's rows since `from`. */
async function logged(from: string) {
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
  const { rows } = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 100 });
  return rows.map(({ action, actor, via, projectId: project, workspaceId: workspace, detail }) => ({ action, actor, via, project, workspace, detail }));
}

test('the Owner\'s turn calls the team\'s connection as the Owner, with one mcp.call row in the account audit log', async () => {
  const { projectId, workspaceId, connectionId, connections } = await granted();
  const from = new Date().toISOString();
  const mcp = createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(env.ACCOUNT_ID), new Set());
  expect(await mcp.discover({})).toEqual([{ connectionId, label: 'Orchard', transport: 'http', machineId: null, available: true, reason: null }]);
  const result = await mcp.invoke({ connectionId, name: 'pick', arguments: {} });
  expect(JSON.stringify(result.value)).toContain('picked');
  expect((await connections.listAudit(env.ACCOUNT_ID, null)).filter(event => event.type === 'tool-invocation' && event.connectionId === connectionId).map(event => [event.principalId, event.toolName, event.outcome])).toEqual([
    [env.ACCOUNT_ID, 'pick', 'started'], [env.ACCOUNT_ID, 'pick', 'succeeded'],
  ]);
  expect(await logged(from)).toEqual([
    { action: 'mcp.call', actor: env.ACCOUNT_ID, via: null, project: projectId, workspace: workspaceId, detail: { connectionId, connection: 'Orchard', tool: 'pick', outcome: 'succeeded' } },
  ]);
});

test('a Member\'s turn calling the team\'s connection is audited as the Member, not the Owner; the connection\'s own audit stays its owner\'s', async () => {
  const { projectId, workspaceId, connectionId, connections } = await granted();
  const member = `p-member-${crypto.randomUUID()}`;
  const from = new Date().toISOString();
  await createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(member, 'Quill Desktop'), new Set()).invoke({ connectionId, name: 'pick', arguments: {} });
  expect(await logged(from)).toEqual([
    { action: 'mcp.call', actor: member, via: 'Quill Desktop', project: projectId, workspace: workspaceId, detail: { connectionId, connection: 'Orchard', tool: 'pick', outcome: 'succeeded' } },
  ]);
  expect((await connections.listAudit(env.ACCOUNT_ID, null)).filter(event => event.connectionId === connectionId).map(event => event.principalId)).toEqual([env.ACCOUNT_ID, env.ACCOUNT_ID]);
});

test('a turn lists its starter\'s connections and the other holders\', the starter\'s winning a service both connected; a non-holder\'s is neither listed nor admitted', async () => {
  const { projectId, workspaceId, connectionId: team } = await granted();
  const starter = `p-starter-${crypto.randomUUID()}`, holder = `p-holder-${crypto.randomUUID()}`, outsider = `p-outsider-${crypto.randomUUID()}`;
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  await index.claimHandle({ workspaceId, principalId: holder, via: 'claim' });
  await index.assignHandle({ workspaceId, principalId: starter, by: holder });
  // The holder has held longest, yet the starter's Orchard wins, and the team's Orchard is shadowed by both.
  await connect(projectId, holder, 'Orchard');
  const starterOrchard = await connect(projectId, starter, 'Orchard');
  const grove = await connect(projectId, holder, 'Grove', `${URL_}/grove`);
  const hidden = await connect(projectId, outsider, 'Hedge', `${URL_}/hedge`);
  const mcp = createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(starter), new Set());
  expect(z.array(z.object({ connectionId: z.string() })).parse(await mcp.discover({})).map(entry => entry.connectionId)).toEqual([starterOrchard, grove]);
  expect(JSON.stringify((await mcp.invoke({ connectionId: grove, name: 'pick', arguments: {} })).value)).toContain('picked');
  await expect(mcp.invoke({ connectionId: hidden, name: 'pick', arguments: {} })).rejects.toThrow('MCP connection is not granted to this workspace');
  // A system turn uses the team's only.
  expect(z.array(z.object({ connectionId: z.string() })).parse(await createCloudRuntimeMcp(env, { projectId, workspaceId }, { principalId: SYSTEM_ACTOR, via: null, deviceId: null, turnId: null, system: true }, new Set()).discover({})).map(entry => entry.connectionId)).toEqual([team]);
});

test('the first Owner\'s own connection is not the team\'s: a Member\'s turn neither lists nor calls it, and the Owner\'s turn prefers it to the team\'s for one service', async () => {
  const { projectId, workspaceId, connectionId: team } = await granted();
  const ownersOrchard = await connect(projectId, env.ACCOUNT_ID, 'Orchard');
  const ownersGrove = await connect(projectId, env.ACCOUNT_ID, 'Grove', `${URL_}/grove`);
  const listed = async (actor: ActingPerson) => z.array(z.object({ connectionId: z.string() })).parse(await createCloudRuntimeMcp(env, { projectId, workspaceId }, actor, new Set()).discover({})).map(entry => entry.connectionId);
  const member = startedBy(`p-member-${crypto.randomUUID()}`);
  expect(await listed(member)).toEqual([team]);
  await expect(createCloudRuntimeMcp(env, { projectId, workspaceId }, member, new Set()).invoke({ connectionId: ownersGrove, name: 'pick', arguments: {} })).rejects.toThrow('MCP connection is not granted to this workspace');
  expect(await listed(startedBy(env.ACCOUNT_ID))).toEqual([ownersGrove, ownersOrchard]);
});

test('a plugin a person turned on themselves is on for their turns only, also where the team has another by the same id', async () => {
  const { projectId, workspaceId } = await granted();
  const mina = `p-mina-${crypto.randomUUID()}`, sam = `p-sam-${crypto.randomUUID()}`, id = `tracker-${crypto.randomUUID()}`;
  for (const [owner, scope, label] of [[mina, 'personal', 'minas'], [sam, 'personal', 'sams'], [env.ACCOUNT_ID, 'team', 'teams']] as const) {
    await principalObject(env.USER_MCP_CONNECTIONS, owner).create(owner, scope, { id, label, enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: `${URL_}/${label}`, headers: [] }, timeoutMs: 5_000 });
  }
  const project = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const labels = async (actor: ActingPerson) => z.array(z.object({ label: z.string() })).parse(await createCloudRuntimeMcp(env, { projectId, workspaceId }, actor, new Set()).discover({})).map(entry => entry.label).filter(label => label !== 'Orchard');
  const call = (actor: ActingPerson) => createCloudRuntimeMcp(env, { projectId, workspaceId }, actor, new Set()).invoke({ connectionId: id, name: 'pick', arguments: {} });
  await project.putOwnMcpGrant({ principalId: mina, connectionId: id, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0 });
  expect([await labels(startedBy(mina)), await labels(startedBy(sam))]).toEqual([['minas'], []]);
  expect(JSON.stringify((await call(startedBy(mina))).value)).toContain('picked');
  await expect(call(startedBy(sam))).rejects.toThrow('MCP connection is not granted to this workspace');
  // Off in Mina's own, the team's takes over for her once a Lead turns it on.
  await project.putOwnMcpGrant({ principalId: mina, connectionId: id, projectSpaceEnabled: false, workspacesEnabled: false, expectedRevision: 1 });
  await project.putMcpGrant({ connectionId: id, enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0, createdBy: env.ACCOUNT_ID });
  expect(await labels(startedBy(mina))).toEqual(['teams']);
  expect(JSON.stringify((await call(startedBy(mina))).value)).toContain('picked');
});

test('a tool call whose mcp.call row cannot be written still answers its result, and the failure is logged', async () => {
  const { projectId, workspaceId, connectionId } = await granted();
  vi.spyOn(CredentialVaultDO.prototype, 'appendAccountAudit').mockImplementation(() => { throw new Error('audit outbox unavailable'); });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const result = await createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(env.ACCOUNT_ID), new Set()).invoke({ connectionId, name: 'pick', arguments: {} });
  expect(JSON.stringify(result.value)).toContain('picked');
  expect(errors.mock.calls.map(([line]) => String(line))).toContainEqual(expect.stringContaining('"event":"audit_append_failed","action":"mcp.call"'));
});

test('a header binding reaches the server as the person who made the connection, one secret.use row per value, the value redacted from the result and kept as delivered; a rule that excludes that person refuses it', async () => {
  const { projectId, workspaceId } = await granted();
  const secrets = env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
  await secrets.put({ projectId, name: 'ORCHARD_KEY', value: 'orchard-key-value', updatedBy: env.ACCOUNT_ID });
  const connectionId = await connect(projectId, 'team', 'Keyed', URL_, [{ name: 'x-orchard-key', secret: { source: 'project', name: 'ORCHARD_KEY' } }]);
  const member = `p-member-${crypto.randomUUID()}`;
  const from = new Date().toISOString();
  const delivered = new Set<string>();
  const mcp = createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(member, 'Quill Desktop'), delivered);
  const text = JSON.stringify((await mcp.invoke({ connectionId, name: 'pick', arguments: {} })).value);
  expect(text).toContain('picked with [redacted]');
  expect(text).not.toContain('orchard-key-value');
  expect([...delivered]).toEqual(['orchard-key-value']);
  expect(await logged(from)).toEqual([
    { action: 'mcp.call', actor: member, via: 'Quill Desktop', project: projectId, workspace: workspaceId, detail: { connectionId, connection: 'Keyed', tool: 'pick', outcome: 'succeeded' } },
    { action: 'secret.use', actor: member, via: 'Quill Desktop', project: projectId, workspace: workspaceId, detail: { name: 'ORCHARD_KEY', scope: 'project', channel: 'connection', connection: 'Keyed' } },
  ]);
  await secrets.setRule({ target: { scope: 'project', projectId, name: 'ORCHARD_KEY' }, rule: { accountRoles: ['member'], projectRoles: [], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false }, roleIds: ['lead', 'engineer', 'viewer'], updatedBy: env.ACCOUNT_ID });
  await expect(mcp.invoke({ connectionId, name: 'pick', arguments: {} })).rejects.toThrow('team role (Owner) can’t use ORCHARD_KEY');
});

/** A physical machine `label` of the account, online, reporting `features`. */
async function machine(label: string, features: string[] = [MCP_HOST_FEATURE]) {
  const machineId = `${label}-${crypto.randomUUID().slice(0, 8)}`;
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({ id: machineId, label, kind: 'physical', provider: 'physical', state: 'online', desiredState: 'online', rpcEndpoint: null, notes: '', lifecycleRevision: 1, operationId: null, error: null });
  await env.TENANT_RELEASES.getByName(env.ACCOUNT_ID).machineProtocol(machineId, { version: null, platform: 'linux-x64', features });
  return machineId;
}

/** The team's stdio server Ledger pinned to `machineId`, granted to the project's workspaces. */
async function pinned(projectId: string, machineId: string) {
  const connectionId = `ledger-${crypto.randomUUID()}`;
  await principalObject(env.USER_MCP_CONNECTIONS, env.ACCOUNT_ID).create(env.ACCOUNT_ID, 'team', { id: connectionId, label: 'Ledger', enabled: true, target: { kind: 'machine', machineId }, transport: { type: 'stdio', command: '/usr/local/bin/ledger-mcp', args: [], cwd: '/srv/ledger', environment: [] }, timeoutMs: 5_000 });
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putMcpGrant({ connectionId, enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0, createdBy: env.ACCOUNT_ID });
  return connectionId;
}

/** A host that answers a listing with `pick` and a call with "picked on the host", recording what it was sent. */
function fakeHost() {
  const calls: Array<{ machineId: string; call: Omit<RuntimeMcpHostCall, 'holders'> }> = [];
  const host: McpHost = async (machineId, call) => {
    calls.push({ machineId, call });
    return call.operation === 'discover' ? [{ name: 'pick', description: 'Picks a row' }] : { content: [{ type: 'text', text: 'picked on the host' }] };
  };
  return { calls, host };
}

test('a workspace with no checkout on machine B calls the team\'s server pinned to B through B\'s host, naming the connection\'s store and the workspace, audited as the turn\'s person', async () => {
  const { projectId, workspaceId } = await granted();
  const machineB = await machine('ledger-cloud-2');
  const connectionId = await pinned(projectId, machineB);
  const { calls, host } = fakeHost();
  const member = `p-member-${crypto.randomUUID()}`;
  const from = new Date().toISOString();
  const mcp = createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(member), new Set(), host);
  expect(await mcp.onAttachment({ connectionId })).toBe(false);
  expect(await mcp.discover({})).toContainEqual({ connectionId, label: 'Ledger', transport: 'stdio', machineId: machineB, available: true, reason: null });
  expect(await mcp.discover({ connectionId })).toEqual([{ name: 'pick', description: 'Picks a row' }]);
  expect(JSON.stringify((await mcp.invoke({ connectionId, name: 'pick', arguments: { row: 1 } })).value)).toContain('picked on the host');
  expect(calls).toEqual([
    { machineId: machineB, call: { operation: 'discover', owner: env.ACCOUNT_ID, workspaceId, args: { connectionId } } },
    { machineId: machineB, call: { operation: 'invoke', owner: env.ACCOUNT_ID, workspaceId, args: { connectionId, name: 'pick', arguments: { row: 1 } } } },
  ]);
  expect(await logged(from)).toEqual([
    { action: 'mcp.call', actor: member, via: null, project: projectId, workspace: workspaceId, detail: { connectionId, connection: 'Ledger', tool: 'pick', outcome: 'succeeded' } },
  ]);
});

test('a server pinned to a machine without mcp-host keeps the old path: a stdio one runs on a checkout there, never through a host', async () => {
  const { projectId, workspaceId } = await granted();
  const connectionId = await pinned(projectId, await machine('ledger-old', []));
  const { calls, host } = fakeHost();
  expect(await createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(env.ACCOUNT_ID), new Set(), host).onAttachment({ connectionId })).toBe(true);
  expect(calls).toEqual([]);
});

test('while its machine is offline a pinned server stays listed, unavailable with the reason and its last tools, and its calls are refused', async () => {
  const { projectId, workspaceId, connections } = await granted();
  const machineB = await machine('ledger-cloud-2');
  const connectionId = await pinned(projectId, machineB);
  const { calls, host } = fakeHost();
  await createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(env.ACCOUNT_ID), new Set(), host).discover({ connectionId });
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).machinePresence(machineB, false);
  const mcp = createCloudRuntimeMcp(env, { projectId, workspaceId }, startedBy(env.ACCOUNT_ID), new Set(), host);
  expect(await mcp.discover({})).toContainEqual({ connectionId, label: 'Ledger', transport: 'stdio', machineId: machineB, available: false, reason: 'Unavailable: ledger-cloud-2 is offline' });
  expect(await mcp.discover({ connectionId })).toEqual([{ name: 'pick', description: 'Picks a row' }]);
  await expect(mcp.invoke({ connectionId, name: 'pick', arguments: {} })).rejects.toThrow('Unavailable: ledger-cloud-2 is offline');
  expect(calls).toHaveLength(1);
  expect(await connections.get(env.ACCOUNT_ID, connectionId)).toMatchObject({ status: 'offline', statusMessage: 'Unavailable: ledger-cloud-2 is offline' });
  expect((await connections.listAudit(env.ACCOUNT_ID, null)).filter(event => event.connectionId === connectionId).map(event => [event.type, event.toolName, event.outcome, event.message])).toEqual([
    ['connection-offline', 'pick', 'failed', 'Unavailable: ledger-cloud-2 is offline'],
  ]);
});

test('a hosted call is claimed once, and only by the machine it was sent to', async () => {
  const call: Omit<RuntimeMcpHostCall, 'holders'> = { operation: 'invoke', owner: env.ACCOUNT_ID, workspaceId: RuntimeWorkspaceIdSchema.parse('riverbend-ledger'), args: { connectionId: 'ledger', name: 'pick', arguments: {} } };
  const claims = await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:claims-${crypto.randomUUID()}`), (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_mcp_host_calls (call_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, call TEXT NOT NULL)');
    state.storage.sql.exec('INSERT INTO runtime_mcp_host_calls(call_id,machine_id,call) VALUES(?,?,?)', 'call-1', 'ledger-cloud-2', JSON.stringify(call));
    return [claimMcpHostCall(state.storage, 'call-1', 'ledger-old'), claimMcpHostCall(state.storage, 'call-1', 'ledger-cloud-2'), claimMcpHostCall(state.storage, 'call-1', 'ledger-cloud-2')];
  });
  expect(claims).toEqual([null, call, null]);
});

test('the fleet holds that a machine was asked to host a call for as long as the call runs, however it ends', async () => {
  await listComputers(['oven-pi']);
  const identity = { projectId: RuntimeProjectIdSchema.parse('oven-ops'), workspaceId: RuntimeWorkspaceIdSchema.parse('oven-ops-timers') };
  const call: Omit<RuntimeMcpHostCall, 'holders'> = { operation: 'invoke', owner: env.ACCOUNT_ID, workspaceId: identity.workspaceId, args: { connectionId: 'ledger', name: 'pick', arguments: {} } };
  // The relay to the machine: it answers with each of these, after noting what the fleet holds.
  const answers = [{ value: 'picked' }, { error: 'The server stopped' }];
  const during: unknown[] = [];
  vi.spyOn(UserRelayDO.prototype, 'fetch').mockImplementation(async () => {
    during.push((await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).machineAdmission('oven-pi'))?.tasks);
    return Response.json(answers.shift());
  });
  const outcomes = await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:hosts-${crypto.randomUUID()}`), async (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_mcp_host_calls (call_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, call TEXT NOT NULL)');
    const host = mcpHostFor(state.storage, env, identity);
    return [await host('oven-pi', call), await host('oven-pi', call).catch((error: unknown) => String(error))];
  });
  expect(outcomes).toEqual(['picked', 'Error: The server stopped']);
  expect(during).toEqual([[{ kind: 'mcp', projectId: 'oven-ops', ref: expect.any(String) }], [{ kind: 'mcp', projectId: 'oven-ops', ref: expect.any(String) }]]);
  expect(answers).toEqual([]);
  expect((await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).machineAdmission('oven-pi'))?.tasks).toEqual([]);
});

test('a hosted call runs while the fleet catalog runs a release that does not record what a machine is asked', async () => {
  await listComputers(['oven-pi']);
  const identity = { projectId: RuntimeProjectIdSchema.parse('oven-ops'), workspaceId: RuntimeWorkspaceIdSchema.parse('oven-ops-timers') };
  vi.spyOn(UserRelayDO.prototype, 'fetch').mockImplementation(async () => Response.json({ value: 'picked' }));
  for (const method of ['beginMachineTask', 'endMachineTask'] as const) vi.spyOn(FleetCatalogDO.prototype, method).mockImplementation(() => { throw new TypeError(`The RPC receiver does not implement the method "${method}".`); });
  const picked = await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:hosts-${crypto.randomUUID()}`), async (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_mcp_host_calls (call_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, call TEXT NOT NULL)');
    return mcpHostFor(state.storage, env, identity)('oven-pi', { operation: 'invoke', owner: env.ACCOUNT_ID, workspaceId: identity.workspaceId, args: { connectionId: 'ledger', name: 'pick', arguments: {} } });
  });
  expect(picked).toBe('picked');
});
