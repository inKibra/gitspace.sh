import type { McpConnectionScope, McpConnection as PluginConnection } from '@gitspace/protocol';
import { redactKnown } from '@gitspace/protocol/redact';
import { personalPrincipals, type ActingPerson } from './acting-person.js';
import { accountObject, principalObject } from './account-objects.js';
import { deliverSecrets } from './secret-delivery.js';
import { z } from 'zod';
import { RuntimeMcpDiscoverArgumentsSchema, RuntimeMcpInvokeArgumentsSchema, RuntimeMcpTaskReferenceSchema, RuntimeJsonSchema, discoveredMcpTools, type RuntimeMcpElicit, type RuntimeMcpHandoff, type RuntimeMcpTaskReference } from '@gitspace/protocol-runtime';
import type { RuntimeMcpHostCall } from '@gitspace/protocol-runtime/machine-controls';
import { MCP_HOST_FEATURE } from '@gitspace/protocol/deployment';
import { ComposioPluginGateway } from './composio-plugins.js';
import { callMcpTool, connectMcp, mcpServerIdentity, type McpConnection } from './mcp-client.js';
import { mcpBackgroundAuth } from './mcp-oauth.js';
import { connectionGrant, type ConnectionGrants } from './project-authority.js';
import { onEitherRelease } from './release-worker.js';
import type { RuntimeIdentity } from './runtime-services.js';
type RuntimeJson = z.infer<typeof RuntimeJsonSchema>;

/** Sends a call to the machine hosting its server, through the relay (`/runtime/mcp`), and answers its value. */
export type McpHost = (machineId: string, call: Omit<RuntimeMcpHostCall, 'holders'>, signal?: AbortSignal) => Promise<RuntimeJson>;
/** Where a connection's calls run: on the machine hosting it (`host`), unavailable while that machine is offline, or
 * here: in the cloud for a network server, on a checkout of the workspace for a stdio one. */
type Placement = { kind: 'host'; machineId: string } | { kind: 'offline'; reason: string } | { kind: 'here' };

const request = z.union([RuntimeMcpInvokeArgumentsSchema, RuntimeMcpDiscoverArgumentsSchema.options[1]]);
function redacted(value: unknown, secrets: readonly string[]): RuntimeJson {
  const text = JSON.stringify(value, (_key, child: unknown) => typeof child !== 'string' ? child
    : redactKnown(child, secrets).replace(/\bBearer\s+[^\s,;]+/giu, 'Bearer [redacted]').replace(/([?&](?:access_token|api_key|token|secret)=)[^&#\s]*/giu, '$1[redacted]'));
  return RuntimeJsonSchema.parse(JSON.parse(text));
}

/** The service a connection reaches, so two people's connections of one service clash: its Composio toolkit, its
 * server's URL, or its stdio command. */
export function connectedService(connection: PluginConnection): string {
  const { transport } = connection;
  if (transport.type === 'composio') return `composio:${transport.toolkit}`;
  if (transport.type === 'stdio') return `stdio:${JSON.stringify([transport.command, ...transport.args])}`;
  return `url:${transport.url}`;
}

/** A server refused its login: `connection` works again once a person signed in to it. */
export class PluginSignInNeeded extends Error {
  constructor(readonly connection: PluginConnection) {
    super(`MCP connection "${connection.label}" needs a person to sign in: Plugins → Custom plugins → Sign in`);
    this.name = 'PluginSignInNeeded';
  }
}

/** A connection a place may use. `secretsIn`: the project its header secrets are read in, null where there is none, and
 * `scope` the workspace they are read for (null: none in particular). `asksIn`: where a server's request for input says it
 * was called from. */
export interface AdmittedConnection { connection: PluginConnection; secretsIn: string | null; scope: RuntimeIdentity['workspaceId'] | null; asksIn: string }
/** What calls are made for: which connections are on there, and which project and workspace audit rows name. */
export interface McpPlace {
  projectId: string | null;
  workspaceId: string | null;
  /** The connections that are on there, preferred first; of two that reach one service, the first is used. */
  connections(): Promise<PluginConnection[]>;
  /** The connection while it is on there; throws when it is not. */
  admit(connectionId: string): Promise<AdmittedConnection>;
}
/** Calls to the servers of a place's connections (`createMcpCalls`). */
export interface McpCalls {
  /** Whether a call runs on a checkout of the workspace (`executeMachine`): a stdio server not run by its host. */
  onAttachment(raw: RuntimeJson): Promise<boolean>;
  /** The connections that are on, one connection's tools in short, or one tool in full. */
  discover(args: RuntimeJson, signal?: AbortSignal): Promise<RuntimeJson>;
  /** One connection's tools in full, as its server describes them. */
  tools(connectionId: string, signal?: AbortSignal): Promise<RuntimeJson>;
  invoke(args: RuntimeJson, signal?: AbortSignal, mcp?: { elicit?: RuntimeMcpElicit; task?: RuntimeMcpTaskReference }): Promise<{ value: RuntimeJson; handoff: RuntimeMcpHandoff | null }>;
}

/** A store a conversation reads connections from: `principalId`'s connections of `scope`. */
interface ConnectionSource { principalId: string; scope: McpConnectionScope }

/** A workspace, where a conversation acts as `actor`: it uses its personal connections (`personalPrincipals`: the actor's,
 * then the other holders') and the team's (`scope` `team`, in the account's store; the first Owner's own there are
 * personal, used only while they act or hold), each while it is on for the project agent or for workspaces. */
function workspacePlace(env: Env, identity: RuntimeIdentity, actor: ActingPerson): McpPlace {
  const authority = () => accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`);
  // Whose connections it uses, in order, read once: a runtime makes one of these per tool call.
  const sources = personalPrincipals(env, identity.workspaceId, actor).then((principals): ConnectionSource[] => [
    ...principals.map((principalId): ConnectionSource => ({ principalId, scope: 'personal' })),
    { principalId: env.ACCOUNT_ID, scope: 'team' },
  ]);
  async function read() {
    const [owners, workspace] = await Promise.all([sources, authority().getWorkspace(identity.workspaceId)]);
    if (!workspace) throw new Error('MCP workspace is unavailable');
    const grants = await onEitherRelease<ConnectionGrants>(
      () => authority().connectionGrants(owners.filter(({ scope }) => scope === 'personal').map(({ principalId }) => principalId)),
      async () => ({ project: await authority().listMcpGrants(), own: [] }),
    );
    const base = workspace.kind === 'base';
    const isOn = (connection: PluginConnection): boolean => {
      const grant = connectionGrant(grants, connection);
      return connection.enabled && grant?.enabled === true && (base ? grant.projectSpaceEnabled : grant.workspacesEnabled);
    };
    return { owners, workspace, base, isOn };
  }
  return {
    projectId: identity.projectId, workspaceId: identity.workspaceId,
    async connections() {
      const { owners, isOn } = await read();
      return (await Promise.all(owners.map(({ principalId, scope }) => principalObject(env.USER_MCP_CONNECTIONS, principalId).list(principalId, scope)))).flat().filter(isOn);
    },
    async admit(connectionId) {
      const { owners, workspace, base, isOn } = await read();
      for (const { principalId, scope } of owners) {
        const connection = await principalObject(env.USER_MCP_CONNECTIONS, principalId).get(principalId, connectionId);
        if (connection?.scope === scope && isOn(connection)) return { connection, secretsIn: identity.projectId, scope: base ? null : identity.workspaceId, asksIn: workspace.name };
      }
      throw new Error('MCP connection is not granted to this workspace');
    },
  };
}
/** The calls of a workspace's conversation acting as `actor` (`createMcpCalls`). */
export function createCloudRuntimeMcp(env: Env, identity: RuntimeIdentity, actor: ActingPerson, delivered: Set<string>, host?: McpHost) {
  return createMcpCalls(env, workspacePlace(env, identity, actor), actor, delivered, host);
}

/** Calls to the servers of the connections `place` has on, made for `actor`. All credentials are resolved inside the
 * account Worker; none enter tool arguments. Each credential sent to a server is added to `delivered`, the set of values
 * the caller's tool results are redacted for. A server pinned to a machine (`target.kind` `machine`) runs there: through
 * `host` on a machine that reports `MCP_HOST_FEATURE`, else as before (a stdio one on a checkout of the workspace there, a
 * network one from here); while that machine is offline it is listed with its last tools, unavailable, and its calls
 * refused. */
export function createMcpCalls(env: Env, place: McpPlace, actor: ActingPerson, delivered: Set<string>, host?: McpHost): McpCalls {
  // Stubs per call: these outlive any one, and one that saw an error stays broken.
  const connections = (principalId: string) => principalObject(env.USER_MCP_CONNECTIONS, principalId);
  const placements = new Map<string, Promise<Placement>>();
  function placement(connection: PluginConnection): Promise<Placement> {
    if (connection.target.kind !== 'machine') return Promise.resolve({ kind: 'here' });
    const machineId = connection.target.machineId;
    let placed = placements.get(machineId);
    if (!placed) {
      placed = Promise.all([accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).getMachine(machineId), accountObject(env.TENANT_RELEASES, env.ACCOUNT_ID).machineReports()]).then(([machine, reports]): Placement => {
        if (!machine || machine.state !== 'online' || machine.desiredState !== 'online') return { kind: 'offline', reason: `Unavailable: ${machine?.label ?? machineId} is offline` };
        return host && reports[machineId]?.features.includes(MCP_HOST_FEATURE) ? { kind: 'host', machineId } : { kind: 'here' };
      });
      placements.set(machineId, placed);
    }
    return placed;
  }
  /** One `mcp.call` row in the account's audit log naming the actor, the person the calls are made for (the system for a
   * turn no person started), best effort (Q-A6): a row that cannot be written is logged and the call's outcome stands. */
  async function accountAudit(connection: PluginConnection, tool: string | null, outcome: 'succeeded' | 'failed' | 'canceled') {
    try {
      await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).appendAccountAudit({
        actor: actor.principalId, via: actor.via, viaDevice: actor.deviceId, action: 'mcp.call', subject: null, projectId: place.projectId, workspaceId: place.workspaceId,
        detail: { connectionId: connection.id, connection: connection.label, tool, outcome },
      });
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit_append_failed', action: 'mcp.call', connectionId: connection.id, message: error instanceof Error ? error.message : String(error) }));
    }
  }
  /** Records an offline host on the connection (its status `offline`, with `reason`) and, for a refused call, in its audit. */
  async function unavailable(connection: PluginConnection, reason: string, tool: string | null) {
    const store = connections(connection.principalId);
    if (connection.status !== 'offline' || connection.statusMessage !== reason) {
      // A concurrent configuration revision wins over this observation.
      await store.recordStatus({ principalId: connection.principalId, connectionId: connection.id, observedRevision: connection.revision, status: 'offline', message: reason }).catch(() => undefined);
    }
    if (tool !== null) await store.appendAudit({ principalId: connection.principalId, projectId: place.projectId, connectionId: connection.id, machineId: connection.target.kind === 'machine' ? connection.target.machineId : null, type: 'connection-offline', toolName: tool, outcome: 'failed', message: reason });
  }
  /** What the place's connection answers `kind`: its tools listed in short (`discover`, or one in full by name), all of them
   * in full (`describe`), or a call's result; `handoff`: the server's task runs on, handed off (`callMcpTool`). `mcp`: how
   * an invocation asks the workspace for input, or resumes a handed-off task (`mcp-elicitation.ts`). */
  async function execute(raw: RuntimeJson, kind: 'discover' | 'describe' | 'invoke', signal?: AbortSignal, mcp?: { elicit?: RuntimeMcpElicit; task?: RuntimeMcpTaskReference }): Promise<{ value: RuntimeJson; handoff: RuntimeMcpHandoff | null }> {
    const invocation = kind === 'invoke' ? RuntimeMcpInvokeArgumentsSchema.parse(raw) : null;
    const args = invocation ?? RuntimeMcpDiscoverArgumentsSchema.options[1].parse(raw);
    const { connection, secretsIn, scope, asksIn } = await place.admit(args.connectionId);
    const placed = await placement(connection);
    if (placed.kind === 'offline') {
      await unavailable(connection, placed.reason, invocation?.name ?? null);
      // A listing answers with the tools the server last listed; a tool's full descriptor or a call needs the server.
      const listed = invocation === null && args.name === undefined ? await connections(connection.principalId).listedTools(connection.principalId, connection.id) : null;
      if (listed === null) throw new Error(placed.reason);
      return { value: RuntimeJsonSchema.parse(listed), handoff: null };
    }
    if (placed.kind === 'host' && host) {
      // The host materializes the server's secrets, writes the connection's own audit and status, and redacts its answer.
      const call: Omit<RuntimeMcpHostCall, 'holders'> = {
        operation: invocation ? 'invoke' : 'discover', owner: connection.principalId, workspaceId: scope,
        args: { connectionId: connection.id, ...(args.name === undefined ? {} : { name: args.name }), ...(invocation ? { arguments: invocation.arguments ?? {} } : {}) },
      };
      try {
        const value = await host(placed.machineId, call, signal);
        if (invocation === null && args.name === undefined) await connections(connection.principalId).recordTools(connection.principalId, connection.id, value);
        if (invocation) await accountAudit(connection, invocation.name, value !== null && typeof value === 'object' && !Array.isArray(value) && value.isError === true ? 'failed' : 'succeeded');
        return { value, handoff: null };
      } catch (error) {
        if (invocation) await accountAudit(connection, invocation.name, signal?.aborted ? 'canceled' : 'failed');
        throw error;
      }
    }
    if (connection.transport.type === 'stdio') throw new Error('Stdio MCP requires an assigned machine effect');
    let headers: Record<string, string>;
    let url: string;
    let type: 'http' | 'sse';
    let timeout = connection.timeoutMs;
    if (connection.transport.type === 'composio') {
      // Its account at Composio was taken back: nothing there answers for it until somebody signs in again.
      if (connection.status === 'sign-in-required') throw new PluginSignInNeeded(connection);
      const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
      const gateway = new ComposioPluginGateway(env, await vault.getProviderSecret('composio'));
      const materialized = await gateway.materialize(connection.principalId, connection.transport);
      ({ headers, url, type } = materialized);
      timeout = materialized.timeoutMs;
    } else {
      const transport = connection.transport;
      // A binding is used as the person who made the connection (the team's: the account), through the connection
      // channel; the audit row names the person the call is made for.
      const names = transport.headers.map(binding => binding.secret.name);
      if (names.length > 0 && secretsIn === null) throw new Error(`"${connection.label}" signs in with a secret of a project: turn it on in one of yours first`);
      const values = secretsIn === null ? {} : await deliverSecrets(env, env.ACCOUNT_ID, {
        principalId: connection.principalId, actor: { principalId: actor.principalId, via: actor.via, deviceId: actor.deviceId }, machineOwner: null,
        projectId: secretsIn, workspaceId: scope, names, channel: 'connection', team: connection.scope === 'team', purpose: connection.label,
      });
      headers = Object.fromEntries(transport.headers.map(binding => {
        const value = values[binding.secret.name];
        if (value === undefined) throw new Error(`MCP secret ${binding.secret.name} is unavailable`);
        return [binding.name, value];
      }));
      ({ url, type } = transport);
    }
    const secrets = Object.values(headers);
    for (const secret of secrets) delivered.add(secret);
    // Composio materializes its own credential; custom servers may answer with an OAuth challenge.
    const authProvider = connection.transport.type === 'composio' ? undefined : await mcpBackgroundAuth(env, connection.id);
    // The connection's own audit is kept in its owner's store under its owner. A finished call also writes one `mcp.call`
    // row to the account's audit log (`accountAudit`).
    const audit = async (outcome: 'started' | 'succeeded' | 'failed' | 'canceled') => {
      await connections(connection.principalId).appendAudit({ principalId: connection.principalId, projectId: place.projectId, connectionId: connection.id, machineId: null, type: 'tool-invocation', toolName: invocation?.name ?? null, outcome, message: null });
      if (outcome !== 'started') await accountAudit(connection, invocation?.name ?? null, outcome);
    };
    let observedRevision = connection.revision;
    const observe = async (status: 'ready' | 'failed' | 'sign-in-required', message: string | null, serverVersion: string | null = null) => {
      try {
        const updated = await connections(connection.principalId).recordStatus({ principalId: connection.principalId, connectionId: connection.id, observedRevision, status, message, serverVersion });
        observedRevision = updated.revision;
      } catch {
        // A concurrent configuration revision wins over this transport observation.
      }
    };
    let opened: McpConnection | undefined;
    try {
      signal?.throwIfAborted();
      opened = await connectMcp({ type, url, headers, ...(authProvider ? { authProvider } : {}), timeout, ...(signal ? { signal } : {}) });
      const { client } = opened;
      const tools = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {}, { timeout, signal });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      const server = mcpServerIdentity(client);
      await observe('ready', null, server);
      if (invocation === null) return { value: redacted(kind === 'describe' ? tools : discoveredMcpTools(tools.map(tool => ({ ...tool, connectionId: connection.id, connectionLabel: connection.label })), args.name), secrets), handoff: null };
      if (!tools.some(tool => tool.name === invocation.name)) throw new Error('MCP tool is not exposed by the granted connection');
      const latest = await place.admit(connection.id);
      if (JSON.stringify(latest.connection.transport) !== JSON.stringify(connection.transport)) throw new Error('MCP configuration changed before invocation');
      await audit('started');
      // A server's task is followed by its connection and URL: a task handed off resumes only on the same server.
      const outcome = await callMcpTool(opened, { endpoint: { connectionId: connection.id, url }, name: invocation.name, arguments: invocation.arguments ?? {}, task: mcp?.task ?? null, timeout, ...(signal ? { signal } : {}), source: { connection: connection.label, server, workspace: asksIn }, elicit: mcp?.elicit ?? null });
      if (outcome.kind === 'handoff') return { value: { task: outcome.reference.taskId, status: outcome.status }, handoff: { reference: RuntimeMcpTaskReferenceSchema.parse(outcome.reference), connection: connection.label, status: outcome.status } };
      const failed = outcome.result !== null && typeof outcome.result === 'object' && !Array.isArray(outcome.result) && outcome.result.isError === true;
      await audit(failed ? 'failed' : 'succeeded');
      return { value: redacted(outcome.result, secrets), handoff: null };
    } catch (error) {
      if (invocation) await audit(signal?.aborted ? 'canceled' : 'failed');
      // The SSE transport reports a 401 that survived re-authorization as an HTTP authentication error. The SDK is
      // imported here, not at module scope, to keep its initialization out of Worker startup (`connectMcp` loads it).
      const { SdkErrorCode, SdkHttpError, UnauthorizedError } = await import('@modelcontextprotocol/client');
      if (error instanceof UnauthorizedError || (error instanceof SdkHttpError && error.code === SdkErrorCode.ClientHttpAuthentication)) {
        await observe('sign-in-required', 'Sign in to connect');
        throw new PluginSignInNeeded(connection);
      }
      const message = String(redacted(error instanceof Error ? error.message : String(error), secrets));
      await observe('failed', message.slice(0, 1024));
      throw new Error(message);
    } finally { await opened?.client.close(); }
  }
  return {
    async onAttachment(raw) {
      const { connection } = await place.admit(request.parse(raw).connectionId);
      return connection.transport.type === 'stdio' && (await placement(connection)).kind === 'here';
    },
    async discover(args, signal) {
      const parsed = RuntimeMcpDiscoverArgumentsSchema.parse(args);
      if ('connectionId' in parsed) return (await execute(parsed, 'discover', signal)).value;
      const taken = new Set<string>();
      const listed: PluginConnection[] = [];
      for (const connection of await place.connections()) {
        if (taken.has(connection.id) || taken.has(connectedService(connection))) continue;
        taken.add(connection.id).add(connectedService(connection));
        listed.push(connection);
      }
      const placed = await Promise.all(listed.map(placement));
      return RuntimeJsonSchema.parse(listed.map((connection, index) => {
        const where = placed[index]!;
        return { connectionId: connection.id, label: connection.label, transport: connection.transport.type, machineId: connection.target.kind === 'machine' ? connection.target.machineId : null, available: where.kind !== 'offline', reason: where.kind === 'offline' ? where.reason : null };
      }));
    },
    tools: async (connectionId, signal) => (await execute({ connectionId }, 'describe', signal)).value,
    invoke: (args, signal, mcp) => execute(args, 'invoke', signal, mcp),
  };
}

/** Namespace calls use the same admitted tool route as direct Session tools. */
export async function invokeMcpNamespace(
  method: 'list' | 'search' | 'describe' | 'call',
  raw: RuntimeJson,
  execute: (tool: 'mcp_discover' | 'mcp_invoke', args: RuntimeJson) => Promise<RuntimeJson>,
): Promise<RuntimeJson> {
  const args = z.object({ connectionId: z.string().optional(), name: z.string().optional(), query: z.string().optional(), limit: z.number().int().min(1).max(1000).optional(), args: z.record(z.string(), RuntimeJsonSchema).optional() }).strict().parse(raw);
  const connections = args.connectionId ? [{ connectionId: args.connectionId }] : z.array(z.object({ connectionId: z.string() })).parse(await execute('mcp_discover', {}));
  const descriptors: Array<Record<string, RuntimeJson> & { name: string; connectionId: string }> = [];
  for (const connection of connections) {
    const tools = z.array(z.record(z.string(), RuntimeJsonSchema)).parse(await execute('mcp_discover', { connectionId: connection.connectionId }));
    for (const tool of tools) {
      const name = z.string().parse(tool.name);
      descriptors.push({ ...tool, name, connectionId: connection.connectionId, qualifiedName: `${connection.connectionId}.${name}` });
    }
  }
  if (method === 'list') return descriptors;
  if (method === 'search') {
    const query = (args.query ?? '').toLowerCase();
    return descriptors.filter(tool => [tool.connectionId, tool.name, String(tool.description ?? '')].some(value => value.toLowerCase().includes(query))).slice(0, args.limit ?? 50);
  }
  const matches = descriptors.filter(tool => tool.qualifiedName === args.name || tool.name === args.name);
  if (matches.length !== 1) throw new Error(matches.length ? 'MCP tool name is ambiguous; use connectionId.toolName' : 'MCP tool is not available in this workspace');
  const selected = matches[0]!;
  // Listings carry names and short descriptions; one tool's full descriptor, input schema included, is discovered by name.
  if (method === 'describe') return { ...z.record(z.string(), RuntimeJsonSchema).parse(await execute('mcp_discover', { connectionId: selected.connectionId, name: selected.name })), connectionId: selected.connectionId, qualifiedName: selected.qualifiedName };
  return execute('mcp_invoke', { connectionId: selected.connectionId, name: selected.name, arguments: args.args ?? {} });
}
