import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type {
  EffectiveSecretMetadata,
  McpAuditEvent,
  McpConnection,
  McpConnectionStatus,
  ProjectMcpGrant,
} from '@gitspace/protocol';
import { MachineMcpCoordinator, hostMcpCall, testMcpCall, type MachineMcpAuthority } from '../src/local-mcp.js';
import { listMachineMcpEnv, setMachineMcpEnv, unsetMachineMcpEnv } from '../src/machine-mcp-env.js';
import { CommandSandbox, configureCommandSandbox } from '@gitspace/supervisor';
import type { RuntimeMcpHostCall } from '@gitspace/protocol-runtime/machine-controls';
import { RuntimeWorkspaceIdSchema } from '@gitspace/protocol-runtime';
import type { SecretUse } from '../src/cloud-space-authority.js';

function connection(input: Partial<McpConnection> & Pick<McpConnection, 'id' | 'label' | 'target' | 'transport'>): McpConnection {
  return {
    principalId: 'principal-a',
    scope: 'team',
    enabled: true,
    timeoutMs: 2_000,
    status: 'offline',
    statusMessage: null,
    statusCheckedAt: null,
    serverFingerprint: null,
    serverVersion: null,
    revision: 1,
    createdAt: '2026-08-31T00:00:00.000Z',
    updatedAt: '2026-08-31T00:00:00.000Z',
    ...input,
  };
}

function grant(connectionId: string, enabled = true): ProjectMcpGrant {
  return {
    projectId: 'project-a',
    connectionId,
    enabled,
    projectSpaceEnabled: enabled,
    workspacesEnabled: enabled,
    revision: 1,
    createdBy: 'machine-a',
    createdAt: '2026-08-31T00:00:00.000Z',
    updatedAt: '2026-08-31T00:00:00.000Z',
  };
}

class FakeMcpAuthority implements MachineMcpAuthority {
  connections: McpConnection[] = [];
  grants: ProjectMcpGrant[] = [];
  readonly audit: Array<Omit<McpAuditEvent, 'principalId' | 'machineId'>> = [];
  readonly secretValues: Record<string, string> = {};
  secretMetadata: EffectiveSecretMetadata[] | null = null;
  readonly uses: SecretUse[] = [];
  unavailable = false;
  /** The store each connection read asked for (`owner`; undefined: the account's). */
  readonly owners: Array<string | undefined> = [];

  async getMcpConnectionStatus(connectionId: string, owner?: string): Promise<McpConnection | null> {
    this.owners.push(owner);
    return structuredClone(this.connections.find((candidate) => candidate.id === connectionId) ?? null);
  }
  async recordMcpConnectionStatus(input: {
    connectionId: string;
    observedRevision: number;
    status: McpConnectionStatus;
    message?: string | null;
    serverFingerprint?: string | null;
    serverVersion?: string | null;
  }): Promise<McpConnection> {
    const current = this.connections.find((candidate) => candidate.id === input.connectionId);
    if (!current || current.revision !== input.observedRevision) throw new Error('revision conflict');
    Object.assign(current, {
      status: input.status,
      statusMessage: input.message ?? null,
      serverFingerprint: input.serverFingerprint ?? null,
      serverVersion: input.serverVersion ?? null,
      statusCheckedAt: new Date().toISOString(),
      revision: current.revision + 1,
    });
    return structuredClone(current);
  }
  async listProjectMcpGrants(projectId: string): Promise<ProjectMcpGrant[]> {
    return structuredClone(this.grants.filter((candidate) => candidate.projectId === projectId));
  }
  async listEffectiveSecrets(projectId: string, _workspaceId: string | null): Promise<EffectiveSecretMetadata[]> {
    if (this.unavailable) throw new Error('Cloud configuration unavailable');
    return this.secretMetadata ?? Object.keys(this.secretValues).map((name) => ({
      projectId, name, revision: 1, source: 'project' as const, updatedAt: '2026-08-31T00:00:00.000Z', updatedBy: 'user-a',
    }));
  }
  /** The project secret names each start asked the cloud for. */
  readonly asked: string[][] = [];
  async materializeProjectSecrets(projectId: string, names: string[], workspaceId: string | null, use: SecretUse): Promise<Record<string, string>> {
    this.uses.push(use);
    this.asked.push(names);
    const authorized = await this.listEffectiveSecrets(projectId, workspaceId);
    if (names.some((name) => !authorized.some((secret) => secret.name === name))) throw new Error('Secret is not authorized');
    return Object.fromEntries(names.map((name) => [name, this.secretValues[name]!]).filter((entry) => entry[1] !== undefined));
  }
  async appendMcpAudit(event: Omit<McpAuditEvent, 'id' | 'principalId' | 'machineId' | 'createdAt'>): Promise<McpAuditEvent> {
    const stored = { ...event, id: crypto.randomUUID(), createdAt: new Date().toISOString() };
    this.audit.push(stored);
    return { ...stored, principalId: 'principal-a', machineId: 'machine-a' };
  }
}

describe('MachineMcpCoordinator', () => {
  function stdioAuthority() {
    const authority = new FakeMcpAuthority();
    authority.connections = [connection({ id: 'stdio', label: 'stdio', target: { kind: 'workspace' }, transport: { type: 'stdio', command: process.execPath, args: [join(import.meta.dir, 'fixtures', 'fake-mcp-stdio.ts')], cwd: null, environment: [] } })];
    authority.grants = [grant('stdio')];
    return authority;
  }
  const scope = { projectId: 'project-a', workspaceId: 'workspace-a', workspacePath: import.meta.dir };
  it('executes granted stdio tools, its bindings as the person who made the connection through the connection channel, and rejects calls after revocation', async () => {
    const authority = stdioAuthority();
    const coordinator = new MachineMcpCoordinator(authority, 'machine-a');
    const tools = await coordinator.execute({ ...scope, operation: 'discover', args: { connectionId: 'stdio' } });
    expect(tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'echo', annotations: expect.objectContaining({ readOnlyHint: true }) })]));
    const result = await coordinator.execute({ ...scope, operation: 'invoke', args: { connectionId: 'stdio', name: 'echo', arguments: { value: 'hello' } } });
    expect(JSON.stringify(result)).toContain('hello');
    expect(authority.uses).toEqual([
      { principalId: 'principal-a', channel: 'connection', team: true, purpose: 'stdio' },
      { principalId: 'principal-a', channel: 'connection', team: true, purpose: 'stdio' },
    ]);
    authority.grants = [];
    await expect(coordinator.execute({ ...scope, operation: 'invoke', args: { connectionId: 'stdio', name: 'echo' } })).rejects.toThrow('not granted');
  });
  it('rejects network transports and a different pinned machine before execution', async () => {
    const authority = stdioAuthority();
    const coordinator = new MachineMcpCoordinator(authority, 'machine-a');
    authority.connections[0]!.target = { kind: 'machine', machineId: 'machine-b' };
    await expect(coordinator.execute({ ...scope, operation: 'discover', args: { connectionId: 'stdio' } })).rejects.toThrow('another machine');
    authority.connections[0]!.transport = { type: 'http', url: 'https://example.com/mcp', headers: [] };
    await expect(coordinator.execute({ ...scope, operation: 'discover', args: { connectionId: 'stdio' } })).rejects.toThrow('only in the cloud');
  });
  it('rechecks grants after secret materialization, before spawning', async () => {
    const authority = stdioAuthority();
    authority.materializeProjectSecrets = async () => { authority.grants = []; return {}; };
    const coordinator = new MachineMcpCoordinator(authority, 'machine-a');
    await expect(coordinator.execute({ ...scope, operation: 'invoke', args: { connectionId: 'stdio', name: 'echo' } })).rejects.toThrow('not granted');
  });
});

describe('hostMcpCall', () => {
  const key = 'ledger-key-value';
  /** Maya's own Ledger server pinned to machine-a, with LEDGER_KEY bound into its environment. */
  function hostedAuthority() {
    const authority = new FakeMcpAuthority();
    authority.connections = [connection({ id: 'ledger', label: 'Ledger', principalId: 'p-maya', scope: 'personal', target: { kind: 'machine', machineId: 'machine-a' }, transport: { type: 'stdio', command: process.execPath, args: [join(import.meta.dir, 'fixtures', 'fake-mcp-stdio.ts')], cwd: import.meta.dir, environment: [{ name: 'LEDGER_KEY', secret: { source: 'project', name: 'LEDGER_KEY' } }] } })];
    authority.grants = [grant('ledger')];
    authority.secretValues.LEDGER_KEY = key;
    return authority;
  }
  /** A claim that answers `call` with these holders, recording what it was asked. */
  function claiming(call: Omit<RuntimeMcpHostCall, 'holders' | 'owner' | 'workspaceId'>, holders: string[]) {
    const asked: unknown[] = [];
    const claim = async (input: { projectId: string; workspaceId: string; callId: string; machineId: string }): Promise<RuntimeMcpHostCall> => {
      asked.push(input);
      return { ...call, owner: 'p-maya', workspaceId: RuntimeWorkspaceIdSchema.parse('workspace-b'), holders };
    };
    return { asked, claim };
  }
  const request = () => new Request('http://machine-a.test/runtime/mcp', { method: 'POST', body: JSON.stringify({ projectId: 'project-a', workspaceId: 'workspace-b', callId: 'call-1' }) });

  it('runs a call for a workspace with no checkout here once it is claimed by its id, from its owner\'s store, its secrets redacted before the answer leaves', async () => {
    const authority = hostedAuthority();
    const { asked, claim } = claiming({ operation: 'invoke', args: { connectionId: 'ledger', name: 'echo', arguments: { value: key } } }, ['p-theo', 'p-maya']);
    const response = await hostMcpCall(request(), { mcp: new MachineMcpCoordinator(authority, 'machine-a'), claim });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(key);
    expect(text).toContain('content');
    expect(asked).toEqual([{ projectId: 'project-a', workspaceId: 'workspace-b', callId: 'call-1', machineId: 'machine-a' }]);
    expect(new Set(authority.owners)).toEqual(new Set(['p-maya']));
    expect(authority.uses).toEqual([{ principalId: 'p-maya', channel: 'connection', team: false, purpose: 'Ledger' }]);
  });

  it('answers a hosted listing as mcp_discover does: names and short descriptions', async () => {
    const { claim } = claiming({ operation: 'discover', args: { connectionId: 'ledger' } }, ['p-maya']);
    const response = await hostMcpCall(request(), { mcp: new MachineMcpCoordinator(hostedAuthority(), 'machine-a'), claim });
    expect(await response.json()).toEqual({ value: [{ name: 'echo', description: 'Echo a value' }, { name: 'wait', description: 'Wait until canceled' }] });
  });

  it('refuses a personal server for a workspace its owner does not hold, before its secrets or process', async () => {
    const authority = hostedAuthority();
    const { claim } = claiming({ operation: 'invoke', args: { connectionId: 'ledger', name: 'echo', arguments: { value: 'hello' } } }, ['p-theo']);
    const response = await hostMcpCall(request(), { mcp: new MachineMcpCoordinator(authority, 'machine-a'), claim });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'MCP connection "Ledger" is its owner\'s own: it runs only in workspaces they hold' });
    expect(authority.uses).toEqual([]);
  });

  it('runs a team server for any workspace, and only servers pinned to this machine', async () => {
    const authority = hostedAuthority();
    authority.connections[0]!.scope = 'team';
    const { claim } = claiming({ operation: 'invoke', args: { connectionId: 'ledger', name: 'echo', arguments: { value: 'hello' } } }, []);
    expect((await hostMcpCall(request(), { mcp: new MachineMcpCoordinator(authority, 'machine-a'), claim })).status).toBe(200);
    authority.connections[0]!.target = { kind: 'workspace' };
    authority.connections[0]!.transport = { type: 'stdio', command: process.execPath, args: [], cwd: null, environment: [] };
    expect(await (await hostMcpCall(request(), { mcp: new MachineMcpCoordinator(authority, 'machine-a'), claim })).json()).toEqual({ error: 'Only a server pinned to this machine runs here for a workspace without a checkout here' });
  });

  it('runs a loopback HTTP server pinned here, its header secrets bound on this machine and redacted from the answer', async () => {
    let sent: string | null = null;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(incoming) {
      if (incoming.method !== 'POST') return new Response(null, { status: 405 });
      sent = incoming.headers.get('x-ledger-key');
      const message = z.object({ id: z.union([z.string(), z.number()]).optional(), method: z.string() }).passthrough().parse(await incoming.json());
      if (message.id === undefined) return new Response(null, { status: 202 });
      const result = message.method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'ledger', version: '1.0.0' } }
        : message.method === 'tools/list' ? { tools: [{ name: 'pick', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: `picked with ${sent}` }] };
      return Response.json({ jsonrpc: '2.0', id: message.id, result });
    } });
    try {
      const authority = hostedAuthority();
      authority.connections[0]!.scope = 'team';
      authority.connections[0]!.transport = { type: 'http', url: `http://127.0.0.1:${server.port}/mcp`, headers: [{ name: 'x-ledger-key', secret: { source: 'project', name: 'LEDGER_KEY' } }] };
      const { claim } = claiming({ operation: 'invoke', args: { connectionId: 'ledger', name: 'pick', arguments: {} } }, []);
      const text = await (await hostMcpCall(request(), { mcp: new MachineMcpCoordinator(authority, 'machine-a'), claim })).text();
      expect<string | null>(sent).toBe(key);
      expect(text).toContain('picked with');
      expect(text).not.toContain(key);
    } finally { await server.stop(true); }
  });

  it('runs nothing the account does not answer for', async () => {
    const authority = hostedAuthority();
    const response = await hostMcpCall(request(), { mcp: new MachineMcpCoordinator(authority, 'machine-a'), claim: async () => { throw new Error('This MCP call was not sent to this machine, or is over'); } });
    expect(await response.json()).toEqual({ error: 'This MCP call was not sent to this machine, or is over' });
    expect(authority.uses).toEqual([]);
    expect(authority.owners).toEqual([]);
  });
});

describe('the machine\'s own store', () => {
  const roots: string[] = [];
  afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });
  /** A team Ledger server pinned to machine-a whose LEDGER_KEY is kept on the machine and LEDGER_REGION is a project secret. */
  async function pinned() {
    const root = await mkdtemp(join(tmpdir(), 'gitspace-mcp-env-'));
    roots.push(root);
    const authority = new FakeMcpAuthority();
    authority.connections = [connection({ id: 'ledger', label: 'Ledger', target: { kind: 'machine', machineId: 'machine-a' }, transport: { type: 'stdio', command: process.execPath, args: [join(import.meta.dir, 'fixtures', 'fake-mcp-stdio.ts')], cwd: import.meta.dir, environment: [
      { name: 'LEDGER_KEY', secret: { source: 'machine', name: 'LEDGER_KEY' } },
      { name: 'LEDGER_REGION', secret: { source: 'project', name: 'LEDGER_REGION' } },
    ] } })];
    authority.grants = [grant('ledger')];
    authority.secretValues.LEDGER_REGION = 'eu-west';
    return { root, authority, coordinator: new MachineMcpCoordinator(authority, 'machine-a', root) };
  }
  const scope = { projectId: 'project-a', workspaceId: 'workspace-a', workspacePath: null };

  it('hands the machine\'s value to the server process and sends it nowhere the cloud sees', async () => {
    const { root, authority, coordinator } = await pinned();
    const value = `ledger-${crypto.randomUUID()}`;
    await setMachineMcpEnv(root, 'ledger', 'LEDGER_KEY', value);
    const seen = join(root, 'seen');
    const result = await coordinator.execute({ ...scope, operation: 'invoke', args: { connectionId: 'ledger', name: 'echo', arguments: { value, envTo: { name: 'LEDGER_KEY', path: seen } } } });
    expect(await readFile(seen, 'utf8')).toBe(value);
    expect(JSON.stringify(result)).not.toContain(value);
    expect(authority.asked).toEqual([['LEDGER_REGION']]);
    expect(authority.audit.map((event) => event.outcome)).toEqual(['started', 'succeeded']);
    expect(JSON.stringify([authority.audit, authority.uses, authority.asked, authority.connections])).not.toContain(value);
  });

  it('refuses to start without the value, naming it and the command that sets it; unset removes it', async () => {
    const { root, authority, coordinator } = await pinned();
    await setMachineMcpEnv(root, 'ledger', 'LEDGER_KEY', `ledger-${crypto.randomUUID()}`);
    expect(await listMachineMcpEnv(root, 'ledger')).toEqual(['LEDGER_KEY']);
    expect(await unsetMachineMcpEnv(root, 'ledger', 'LEDGER_KEY')).toBe(true);
    expect(await listMachineMcpEnv(root, 'ledger')).toEqual([]);
    const seen = join(root, 'seen');
    await expect(coordinator.execute({ ...scope, operation: 'invoke', args: { connectionId: 'ledger', name: 'echo', arguments: { value: 'x', envTo: { name: 'LEDGER_KEY', path: seen } } } }))
      .rejects.toThrow('MCP connection "Ledger" needs LEDGER_KEY on this machine. Set it here with: gitspace machine mcp env set ledger LEDGER_KEY');
    expect(existsSync(seen)).toBe(false);
    expect(authority.asked).toEqual([]);
  });

  it('runs a machine value only in a server pinned to a machine', async () => {
    const { root, authority, coordinator } = await pinned();
    await setMachineMcpEnv(root, 'ledger', 'LEDGER_KEY', `ledger-${crypto.randomUUID()}`);
    authority.connections[0]!.target = { kind: 'workspace' };
    authority.connections[0]!.transport = { ...authority.connections[0]!.transport, type: 'stdio', command: process.execPath, args: [join(import.meta.dir, 'fixtures', 'fake-mcp-stdio.ts')], cwd: null, environment: [{ name: 'LEDGER_KEY', secret: { source: 'machine', name: 'LEDGER_KEY' } }] };
    await expect(coordinator.execute({ ...scope, workspacePath: import.meta.dir, operation: 'discover', args: { connectionId: 'ledger' } })).rejects.toThrow('runs only pinned to one');
  });

  it('starts a pinned server apart for each project it is turned on in, in a folder of its own unless one was chosen', async () => {
    const { root, authority, coordinator } = await pinned();
    const sandbox = new CommandSandbox({
      environmentRoot: root, launchers: root, measured: { namespaces: false, landlock: 0, sockets: false, seatbelt: false }, setting: 'off', shared: [],
      workspaceOf: () => null, checkoutRoots: () => [], temporaryFolder: async () => root,
    });
    const started: { id: string; cwd: string | null }[] = [];
    sandbox.confineServer = async (id, _argv, cwd) => { started.push({ id, cwd }); return null; };
    configureCommandSandbox(sandbox);
    try {
      const target = { kind: 'machine' as const, machineId: 'machine-a' }, transport = { type: 'stdio' as const, command: process.execPath, args: [join(import.meta.dir, 'fixtures', 'fake-mcp-stdio.ts')], cwd: null, environment: [] };
      authority.connections = [connection({ id: 'ledger', label: 'Ledger', target, transport })];
      authority.grants = [grant('ledger'), { ...grant('ledger'), projectId: 'project-b' }];
      // From a workspace whose checkout is here, too, it belongs to none.
      for (const [projectId, workspacePath] of [['project-a', null], ['project-a', import.meta.dir], ['project-b', null]] as const) {
        await coordinator.execute({ ...scope, projectId, workspacePath, operation: 'discover', args: { connectionId: 'ledger' } });
      }
      expect(started.map(({ cwd }) => cwd)).toEqual([null, null, null]);
      expect(started[0]?.id).toBe(started[1]?.id ?? '');
      expect(started[2]?.id).not.toBe(started[0]?.id);
    } finally { configureCommandSandbox(null); }
  });
});

describe('testMcpCall', () => {
  const request = () => new Request('http://machine-a.test/runtime/mcp/test', { method: 'POST', body: JSON.stringify({ callId: 'test-1' }) });
  const fixture = { type: 'stdio' as const, command: process.execPath, args: [join(import.meta.dir, 'fixtures', 'fake-mcp-stdio.ts')], cwd: import.meta.dir };

  it('starts a claimed draft and lists its tools as mcp_discover does, claiming it by its id for this machine', async () => {
    const asked: unknown[] = [];
    const response = await testMcpCall(request(), { machineId: 'machine-a', claim: async (input) => { asked.push(input); return { start: fixture, timeoutMs: 5_000 }; } });
    expect(await response.json()).toEqual({ value: [{ name: 'echo', description: 'Echo a value' }, { name: 'wait', description: 'Wait until canceled' }] });
    expect(asked).toEqual([{ callId: 'test-1', machineId: 'machine-a' }]);
  });

  it('answers why a server didn’t start, and why the account didn’t answer for a test', async () => {
    const missing = await testMcpCall(request(), { machineId: 'machine-a', claim: async () => ({ start: { ...fixture, command: join(import.meta.dir, 'fixtures', 'no-such-mcp') }, timeoutMs: 5_000 }) });
    expect(missing.status).toBe(409);
    expect(z.object({ error: z.string().min(1) }).safeParse(await missing.json()).success).toBe(true);
    const refused = await testMcpCall(request(), { machineId: 'machine-a', claim: async () => { throw new Error('This MCP test is not this machine’s, or is over'); } });
    expect(await refused.json()).toEqual({ error: 'This MCP test is not this machine’s, or is over' });
  });
});
