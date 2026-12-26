import { machineMcpEnvRoot, readMachineMcpEnv } from './machine-mcp-env.js';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { executeMcpNetwork, executeMcpStdio, type McpStdioResult } from '@gitspace/supervisor';
import type { McpAuditEvent, McpConnection, McpConnectionStatus, ProjectMcpGrant } from '@gitspace/protocol';
import { redactKnown } from '@gitspace/protocol/redact';
import { discoveredMcpTools } from '@gitspace/protocol-runtime';
import { RuntimeMcpHostRequestSchema, RuntimeMcpTestRequestSchema, type RuntimeMcpHostCall, type RuntimeMcpTestCall } from '@gitspace/protocol-runtime/machine-controls';
import type { SecretUse } from './cloud-space-authority.js';

/** `owner`: the person whose store holds the connection, for a server this machine hosts; absent, the account's store. */
export interface MachineMcpAuthority {
  getMcpConnectionStatus(connectionId: string, owner?: string): Promise<McpConnection | null>;
  recordMcpConnectionStatus(input: {
    connectionId: string;
    owner?: string;
    observedRevision: number;
    status: McpConnectionStatus;
    message?: string | null;
    serverFingerprint?: string | null;
    serverVersion?: string | null;
  }): Promise<McpConnection>;
  listProjectMcpGrants(projectId: string): Promise<ProjectMcpGrant[]>;
  materializeProjectSecrets(projectId: string, names: string[], workspaceId: string | null, use: SecretUse): Promise<Record<string, string>>;
  appendMcpAudit(event: Omit<McpAuditEvent, 'id' | 'principalId' | 'machineId' | 'createdAt'> & { owner?: string }): Promise<McpAuditEvent>;
}

const requestSchema = z.object({ connectionId: z.string().min(1), name: z.string().min(1).optional(), arguments: z.record(z.string(), z.unknown()).optional() }).strict();
export class MachineMcpCoordinator {
  private readonly statusRevision = new Map<string, number>();
  private readonly statusQueue = new Map<string, Promise<void>>();
  /** `envRoot`: the machine's own store (`machineMcpEnvRoot`). */
  constructor(readonly authority: MachineMcpAuthority, readonly machineId: string, readonly envRoot = machineMcpEnvRoot()) {}

  /** Runs one discovery or invocation, a process per call for a stdio server. Without `hosted`, for a workspace with a
   * checkout here (`workspacePath`): its stdio servers, a pinned one only if pinned to this machine. With `hosted`, a
   * call this machine hosts for a workspace on any machine (`hostMcpCall`): only a server pinned to this machine, stdio
   * or network (a loopback URL is this machine's), from `owner`'s store; a personal one only while its owner is among the
   * workspace's handle `holders`. Its project secrets are materialized here and its machine values read from this
   * machine's store; both are redacted from what it answers. */
  async execute(input: { projectId: string; workspaceId: string | null; workspacePath: string | null; hosted?: { owner: string; holders: readonly string[] }; operation: 'discover' | 'invoke'; args: unknown; signal?: AbortSignal }): Promise<unknown> {
    const args = requestSchema.parse(input.args);
    const hosted = input.hosted;
    const authorize = async () => {
      const [connection, grants] = await Promise.all([this.authority.getMcpConnectionStatus(args.connectionId, hosted?.owner), this.authority.listProjectMcpGrants(input.projectId)]);
      const grant = grants.find(grant => grant.connectionId === args.connectionId);
      if (!connection?.enabled || !grant?.enabled || (input.workspaceId === null ? !grant.projectSpaceEnabled : !grant.workspacesEnabled)) throw new Error('MCP connection is not granted to this workspace');
      if (!hosted && connection.transport.type !== 'stdio') throw new Error('Network MCP executes only in the cloud');
      if (connection.target.kind === 'machine' && connection.target.machineId !== this.machineId) throw new Error('MCP connection belongs to another machine');
      if (hosted && connection.target.kind !== 'machine') throw new Error('Only a server pinned to this machine runs here for a workspace without a checkout here');
      if (hosted && connection.scope === 'personal' && !hosted.holders.includes(connection.principalId)) throw new Error(`MCP connection "${connection.label}" is its owner's own: it runs only in workspaces they hold`);
      return connection;
    };
    const connection = await authorize();
    const transport = connection.transport;
    if (transport.type === 'composio') throw new Error('Composio plugins run in the cloud');
    const bindings = transport.type === 'stdio' ? transport.environment : transport.headers;
    // A machine value is read here and never leaves: a missing one refuses the start by name, before any process.
    const machineNames = bindings.flatMap(binding => binding.secret.source === 'machine' ? [binding.secret.name] : []);
    const machineValues = machineNames.length === 0 ? {} : connection.target.kind === 'machine' ? await readMachineMcpEnv(this.envRoot, connection.id) : null;
    if (machineValues === null) throw new Error(`MCP connection "${connection.label}" takes values kept on a machine, so it runs only pinned to one`);
    const missing = machineNames.find(name => machineValues[name] === undefined);
    if (missing !== undefined) throw new Error(`MCP connection "${connection.label}" needs ${missing} on this machine. Set it here with: gitspace machine mcp env set ${connection.id} ${missing}`);
    // A project binding is used as the person who made the connection, through the connection channel; a team
    // connection's never takes a secret given only while holding.
    const projectNames = bindings.flatMap(binding => binding.secret.source === 'project' ? [binding.secret.name] : []);
    const values = await this.authority.materializeProjectSecrets(input.projectId, projectNames, input.workspaceId, { principalId: connection.principalId, channel: 'connection', team: connection.scope === 'team', purpose: connection.label });
    const bound = Object.fromEntries(bindings.map(binding => {
      const value = binding.secret.source === 'machine' ? machineValues[binding.secret.name] : values[binding.secret.name];
      if (value === undefined) throw new Error('MCP project secret is unavailable');
      return [binding.name, value];
    }));
    const known = [...Object.values(values), ...Object.values(machineValues)];
    const redact = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, child: unknown) => typeof child === 'string' ? redactKnown(child, known) : child));
    const event = { projectId: input.projectId, connectionId: connection.id, owner: connection.principalId, type: 'tool-invocation' as const, toolName: args.name ?? null, message: null };
    const operation = {
      timeoutMs: connection.timeoutMs, operation: input.operation, name: args.name, arguments: args.arguments, signal: input.signal,
      authorize: async () => {
        const current = await authorize();
        if (JSON.stringify(current.transport) !== JSON.stringify(transport)) throw new Error('MCP configuration changed before invocation');
      },
    };
    let run: () => Promise<McpStdioResult>;
    if (transport.type === 'stdio') {
      const stdio = { ...operation, command: transport.command, args: transport.args, env: bound };
      if (input.workspacePath === null || connection.target.kind === 'machine') {
        // One for each project it is turned on in: what a server keeps of one project's work, another's never sees.
        run = () => executeMcpStdio({ ...stdio, cwd: transport.cwd, server: JSON.stringify([connection.principalId, connection.id, input.projectId]) });
      } else {
        const root = input.workspacePath, configured = transport.cwd ?? '.';
        if (isAbsolute(configured)) throw new Error('Workspace MCP cwd must be relative');
        const cwd = resolve(root, configured);
        const relativeCwd = relative(root, cwd);
        if (relativeCwd === '..' || relativeCwd.startsWith('../') || isAbsolute(relativeCwd)) throw new Error('MCP cwd escapes its assigned checkout');
        run = () => executeMcpStdio({ ...stdio, cwd });
      }
    } else {
      run = () => executeMcpNetwork({ ...operation, type: transport.type, url: transport.url, headers: bound });
    }
    try {
      if (input.operation === 'invoke') await this.appendAudit({ ...event, outcome: 'started' });
      const { value: result, serverVersion } = await run();
      this.queueStatus(connection, 'ready', null, null, serverVersion);
      if (input.operation === 'invoke') await this.appendAudit({ ...event, outcome: result && typeof result === 'object' && 'isError' in result && result.isError ? 'failed' : 'succeeded' });
      return redact(result);
    } catch (error) {
      const message = String(redact(error instanceof Error ? error.message : String(error)));
      if (input.operation === 'invoke') await this.appendAudit({ ...event, outcome: input.signal?.aborted ? 'canceled' : 'failed', message });
      await this.recordFailure(connection, input.projectId, message);
      throw new Error(message);
    }
  }

  queueStatus(
    connection: McpConnection,
    status: McpConnectionStatus,
    message: string | null,
    serverFingerprintValue: string | null = null,
    serverVersion: string | null = null,
  ): void {
    if (!this.statusRevision.has(connection.id)) this.statusRevision.set(connection.id, connection.revision);
    const previous = this.statusQueue.get(connection.id) ?? Promise.resolve();
    const next = previous.then(async () => {
      const observedRevision = this.statusRevision.get(connection.id) ?? connection.revision;
      try {
        const updated = await this.authority.recordMcpConnectionStatus({
          connectionId: connection.id,
          owner: connection.principalId,
          observedRevision,
          status,
          message,
          serverFingerprint: serverFingerprintValue,
          serverVersion,
        });
        this.statusRevision.set(connection.id, updated.revision);
      } catch {
        this.statusRevision.delete(connection.id);
      }
    });
    const settled = next.finally(() => {
      if (this.statusQueue.get(connection.id) === settled) this.statusQueue.delete(connection.id);
    });
    this.statusQueue.set(connection.id, settled);
  }

  async appendAudit(event: Omit<McpAuditEvent, 'id' | 'principalId' | 'machineId' | 'createdAt'> & { owner?: string }): Promise<void> {
    try {
      await this.authority.appendMcpAudit(event);
    } catch {
      // Audit transport failure must not make an already-authorized MCP lifecycle fail closed.
    }
  }

  async recordFailure(connection: McpConnection, projectId: string, message: string): Promise<void> {
    this.queueStatus(connection, 'failed', message);
    await this.appendAudit({
      projectId,
      connectionId: connection.id,
      owner: connection.principalId,
      type: 'connection-failure',
      toolName: null,
      outcome: 'failed',
      message,
    });
  }
}

/** Answers `/runtime/mcp` (`MCP_HOST_FEATURE`): a call to a server pinned to this machine, from a workspace on any
 * machine. The request names only the call; `claim` asks the account for it (`runtime.mcp.call`), which answers it once
 * and only to this machine, so nothing reaching this endpoint through the relay runs a server by itself. */
export async function hostMcpCall(request: Request, options: { mcp: MachineMcpCoordinator; claim: (input: { projectId: string; workspaceId: string; callId: string; machineId: string }) => Promise<RuntimeMcpHostCall> }): Promise<Response> {
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const parsed = RuntimeMcpHostRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response('Invalid MCP call', { status: 400 });
  try {
    const call = await options.claim({ ...parsed.data, machineId: options.mcp.machineId });
    const result = await options.mcp.execute({ projectId: parsed.data.projectId, workspaceId: call.workspaceId, workspacePath: null, hosted: { owner: call.owner, holders: call.holders }, operation: call.operation, args: call.args, signal: request.signal });
    const value = call.operation === 'discover' ? discoveredMcpTools(z.array(z.object({ name: z.string() }).passthrough()).parse(result), call.args.name) : result;
    return Response.json({ value });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
  }
}

/** Answers `/runtime/mcp/test` (`MCP_TEST_FEATURE`): starts a server not yet saved and lists its tools. The request
 * names only the test; `claim` asks the account for it (`runtime.mcp.test`), which answers it once and only to this
 * machine. It starts with none of the server's secret bindings, and saves and audits nothing. */
export async function testMcpCall(request: Request, options: { machineId: string; claim: (input: { callId: string; machineId: string }) => Promise<RuntimeMcpTestCall> }): Promise<Response> {
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const parsed = RuntimeMcpTestRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response('Invalid MCP test', { status: 400 });
  try {
    const { start, timeoutMs } = await options.claim({ ...parsed.data, machineId: options.machineId });
    const operation = { timeoutMs, operation: 'discover' as const, signal: request.signal, authorize: async () => {} };
    const { value } = start.type === 'stdio'
      ? await executeMcpStdio({ ...operation, command: start.command, args: start.args, cwd: start.cwd, env: {}, server: `test:${crypto.randomUUID()}` })
      : await executeMcpNetwork({ ...operation, type: start.type, url: start.url, headers: {} });
    return Response.json({ value: discoveredMcpTools(z.array(z.object({ name: z.string() }).passthrough()).parse(value), undefined) });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
  }
}
