import { z } from 'zod';
import { type InputOf } from 'result-rpc'; import { wire, richObjectJsonSchema } from './json-wire.js';

const identifierSchema = z.string().min(1).max(160);
const labelSchema = z.string().trim().min(1).max(120);
const secretNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u, 'Secret names must be uppercase environment-style names');
const environmentNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, 'Environment names must be exact variable names');
const headerNameSchema = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u, 'Header names must be exact HTTP field names');
const absoluteCommandSchema = z.string().refine((value) => value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value), 'Executable path must be absolute');
const exactPackageSchema = /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)@(?:v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|[0-9a-f]{7,40})$/u;
/** A connection id that names its file in the machine's store, `~/.gitspace/mcp/<connectionId>.env`. */
export const MACHINE_STORE_CONNECTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u;

/** Where a binding's value comes from: a GitSpace secret the project gives the connection (`project`), or the hosting
 * machine's own store (`machine`): `~/.gitspace/mcp/<connectionId>.env` on that machine, which the cloud never sees.
 * A `machine` value is only for a server pinned to a machine. */
export const mcpSecretReferenceSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('project'), name: secretNameSchema }),
  z.object({ source: z.literal('machine'), name: secretNameSchema }),
]);
export type McpSecretReference = z.infer<typeof mcpSecretReferenceSchema>;

export const mcpEnvironmentBindingSchema = z.object({
  name: environmentNameSchema,
  secret: mcpSecretReferenceSchema,
});
export type McpEnvironmentBinding = z.infer<typeof mcpEnvironmentBindingSchema>;

export const mcpHeaderBindingSchema = z.object({
  name: headerNameSchema,
  secret: mcpSecretReferenceSchema,
});
export type McpHeaderBinding = z.infer<typeof mcpHeaderBindingSchema>;

export const mcpCustomExecutionTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace') }),
  z.object({ kind: z.literal('machine'), machineId: identifierSchema }),
]);
export type McpCustomExecutionTarget = z.infer<typeof mcpCustomExecutionTargetSchema>;
export const mcpExecutionTargetSchema = z.union([
  mcpCustomExecutionTargetSchema,
  z.object({ kind: z.literal('cloud') }),
]);
export type McpExecutionTarget = z.infer<typeof mcpExecutionTargetSchema>;

export const mcpStdioTransportSchema = z.object({
  type: z.literal('stdio'),
  command: z.string().min(1).max(4_096),
  args: z.array(z.string().max(16_384)).max(256),
  cwd: z.string().min(1).max(4_096).nullable(),
  environment: z.array(mcpEnvironmentBindingSchema).max(128),
});
export type McpStdioTransport = z.infer<typeof mcpStdioTransportSchema>;

/** How GitSpace signs in to an OAuth-protected server. Absent: the client registers itself (dynamic registration).
 * `metadata-document`: the client id is the account's client metadata document URL, for authorization servers that
 * advertise support. `preregistered`: a client registered in advance; its secret is write-only, kept sealed in the
 * vault and sent to the token endpoint, and `hasSecret` says whether one is stored. */
export const mcpSignInSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('metadata-document') }),
  z.object({ method: z.literal('preregistered'), clientId: z.string().trim().min(1).max(512), hasSecret: z.boolean() }),
]);
export type McpSignIn = z.infer<typeof mcpSignInSchema>;

export const mcpHttpTransportSchema = z.object({
  type: z.literal('http'),
  url: z.string().url().max(8_192),
  headers: z.array(mcpHeaderBindingSchema).max(128),
  signIn: mcpSignInSchema.optional(),
});
export type McpHttpTransport = z.infer<typeof mcpHttpTransportSchema>;

export const mcpSseTransportSchema = z.object({
  type: z.literal('sse'),
  url: z.string().url().max(8_192),
  headers: z.array(mcpHeaderBindingSchema).max(128),
  signIn: mcpSignInSchema.optional(),
});
export type McpSseTransport = z.infer<typeof mcpSseTransportSchema>;

export const mcpCustomTransportSchema = z.discriminatedUnion('type', [
  mcpStdioTransportSchema,
  mcpHttpTransportSchema,
  mcpSseTransportSchema,
]);
export type McpCustomTransport = z.infer<typeof mcpCustomTransportSchema>;
const uniqueToolSlugs = z.array(identifierSchema).max(512).refine((tools) => new Set(tools).size === tools.length, 'Composio tool exceptions must be unique');
/** Tool groups follow Composio's hints; a tool flagged destructive is destructive even when also read-only. */
export const composioToolGroupSchema = z.enum(['readOnly', 'write', 'destructive']);
export type ComposioToolGroup = z.infer<typeof composioToolGroupSchema>;
/** Group settings decide every tool, including tools Composio adds later; `allow`/`deny` are per-tool exceptions. */
export const composioToolPolicySchema = z.object({
  groups: z.object({ readOnly: z.boolean(), write: z.boolean(), destructive: z.boolean() }).strict(),
  allow: uniqueToolSlugs,
  deny: uniqueToolSlugs,
}).strict().refine((policy) => !policy.allow.some((slug) => policy.deny.includes(slug)), 'A Composio tool cannot be both allowed and denied');
export type ComposioToolPolicy = z.infer<typeof composioToolPolicySchema>;
/** What an app is connected with when nobody chose: deleting is the one thing that can't be taken back, so it starts off. */
export const DEFAULT_COMPOSIO_TOOL_GROUPS: Readonly<ComposioToolPolicy['groups']> = { readOnly: true, write: true, destructive: false };
export const mcpComposioTransportSchema = z.object({
  type: z.literal('composio'),
  toolkit: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,159}$/u),
  connectedAccountId: identifierSchema,
  toolPolicy: composioToolPolicySchema,
});
export type McpComposioTransport = z.infer<typeof mcpComposioTransportSchema>;
export const mcpTransportSchema = z.union([mcpCustomTransportSchema, mcpComposioTransportSchema]);
export type McpTransport = z.infer<typeof mcpTransportSchema>;

/** `sign-in-required`: the server answered with an OAuth Bearer challenge and GitSpace holds no usable token for it.
 * `expired`: Composio reports the plugin's connected account expired or revoked; Reconnect authorizes it again. */
export const mcpConnectionStatusSchema = z.enum(['disabled', 'connecting', 'ready', 'offline', 'failed', 'sign-in-required', 'expired']);
export type McpConnectionStatus = z.infer<typeof mcpConnectionStatusSchema>;

/** Whose connection it is: the team's, kept in the account's store and managed by Owners and Admins
 * (`account.connections`), or the person's (or bot's) own. The account's store holds the team's and the first Owner's
 * own; every other principal's store holds only their own. */
export const MCP_CONNECTION_SCOPES = ['team', 'personal'] as const;
export const mcpConnectionScopeSchema = z.enum(MCP_CONNECTION_SCOPES);
export type McpConnectionScope = z.infer<typeof mcpConnectionScopeSchema>;

export const mcpConnectionDraftSchema = z.object({
  id: identifierSchema,
  label: labelSchema,
  enabled: z.boolean(),
  target: mcpCustomExecutionTargetSchema,
  transport: mcpCustomTransportSchema,
  timeoutMs: z.number().int().min(0).max(10 * 60_000),
}).superRefine((draft, context) => {
  if (draft.transport.type === 'stdio') {
    if (draft.target.kind !== 'machine' && draft.transport.cwd && absoluteCommandSchema.safeParse(draft.transport.cwd).success) {
      context.addIssue({ code: 'custom', path: ['transport', 'cwd'], message: 'Workspace-targeted stdio cwd must be relative to the workspace root' });
    }
    if (draft.target.kind === 'machine' && draft.transport.cwd && !absoluteCommandSchema.safeParse(draft.transport.cwd).success) {
      context.addIssue({ code: 'custom', path: ['transport', 'cwd'], message: 'Machine-targeted stdio cwd must be an absolute path' });
    }
    const command = draft.transport.command;
    const executable = command.replaceAll('\\', '/').split('/').at(-1)?.replace(/\.cmd$/iu, '');
    if (executable === 'bunx' || executable === 'npx') {
      const allowedFlag = executable === 'bunx' ? '--bun' : '--yes';
      const packageIndex = draft.transport.args[0] === allowedFlag ? 1 : 0;
      const packageArg = draft.transport.args[packageIndex];
      if (!packageArg || !exactPackageSchema.test(packageArg)) {
        context.addIssue({ code: 'custom', path: ['transport', 'args'], message: `${executable} requires an exact package version or commit as its package argument` });
      }
    } else if (!absoluteCommandSchema.safeParse(command).success) {
      context.addIssue({ code: 'custom', path: ['transport', 'command'], message: 'stdio command must be bunx, npx, or an absolute executable path' });
    }
  } else if (URL.canParse(draft.transport.url)) {
    // One that isn't an address at all is the transport's own issue.
    const url = new URL(draft.transport.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      context.addIssue({ code: 'custom', path: ['transport', 'url'], message: 'HTTP and SSE MCP URLs must use http or https' });
    }
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]') {
      if (draft.target.kind !== 'machine') {
        context.addIssue({ code: 'custom', path: ['target'], message: 'Loopback MCP URLs must be pinned to a machine' });
      }
    }
  }
  const bindings = draft.transport.type === 'stdio' ? draft.transport.environment : draft.transport.headers;
  if (bindings.some((binding) => binding.secret.source === 'machine')) {
    if (draft.target.kind !== 'machine') context.addIssue({ code: 'custom', path: ['transport'], message: 'A value kept on a machine is only for a server pinned to that machine' });
    if (!MACHINE_STORE_CONNECTION_ID.test(draft.id)) context.addIssue({ code: 'custom', path: ['id'], message: 'A connection that takes values kept on its machine needs an id of letters, digits, dots, dashes and underscores' });
  }
  const names = draft.transport.type === 'stdio'
    ? draft.transport.environment.map((entry) => entry.name)
    : draft.transport.headers.map((entry) => entry.name.toLowerCase());
  if (new Set(names).size !== names.length) {
    context.addIssue({ code: 'custom', path: ['transport'], message: 'MCP secret bindings must have unique destination names' });
  }
});
export type McpConnectionDraft = z.infer<typeof mcpConnectionDraftSchema>;

export const composioPluginToolkitSchema = z.object({
  slug: identifierSchema,
  name: labelSchema,
  description: z.string().max(2_048).nullable(),
  logoUrl: z.string().url().max(8_192).nullable(),
  toolsCount: z.number().int().nonnegative(),
});
export type ComposioPluginToolkit = z.infer<typeof composioPluginToolkitSchema>;

export const composioPluginToolSchema = z.object({
  slug: identifierSchema,
  name: labelSchema,
  description: z.string().max(4_096).nullable(),
  readOnly: z.boolean(),
  destructive: z.boolean(),
});
export type ComposioPluginTool = z.infer<typeof composioPluginToolSchema>;

export function composioToolGroup(tool: Pick<ComposioPluginTool, 'readOnly' | 'destructive'>): ComposioToolGroup {
  if (tool.destructive) return 'destructive';
  return tool.readOnly ? 'readOnly' : 'write';
}

export function composioToolAllowed(policy: ComposioToolPolicy, tool: Pick<ComposioPluginTool, 'slug' | 'readOnly' | 'destructive'>): boolean {
  if (policy.deny.includes(tool.slug)) return false;
  if (policy.allow.includes(tool.slug)) return true;
  return policy.groups[composioToolGroup(tool)];
}

export const composioPluginCatalogSchema = z.object({
  configured: z.boolean(),
  toolkits: z.array(composioPluginToolkitSchema),
});
export type ComposioPluginCatalog = z.infer<typeof composioPluginCatalogSchema>;

export const composioSetupSchema = z.object({
  configured: z.boolean(),
  source: z.enum(['account', 'platform']).nullable(),
  updatedAt: z.string().datetime().nullable(),
});
export type ComposioSetup = z.infer<typeof composioSetupSchema>;

export const composioPluginAuthorizationSchema = z.object({
  connection: z.lazy(() => mcpConnectionSchema),
  redirectUrl: z.string().url().max(8_192),
});
export type ComposioPluginAuthorization = z.infer<typeof composioPluginAuthorizationSchema>;

export const composioMcpMaterializationSchema = z.object({
  type: z.enum(['http', 'sse']),
  url: z.string().url().max(8_192),
  headers: z.record(z.string(), z.string()),
  timeoutMs: z.number().int().min(0).max(10 * 60_000),
});
export type ComposioMcpMaterialization = z.infer<typeof composioMcpMaterializationSchema>;

export const mcpConnectionSchema = z.object({
  principalId: identifierSchema,
  scope: mcpConnectionScopeSchema,
  label: labelSchema,
  enabled: z.boolean(),
  target: mcpExecutionTargetSchema,
  transport: mcpTransportSchema,
  timeoutMs: z.number().int().min(0).max(10 * 60_000),
  id: identifierSchema,
  status: mcpConnectionStatusSchema,
  statusMessage: z.string().max(1_024).nullable(),
  statusCheckedAt: z.string().datetime().nullable(),
  serverFingerprint: z.string().max(512).nullable(),
  serverVersion: z.string().max(256).nullable(),
  revision: z.number().int().positive(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type McpConnection = z.infer<typeof mcpConnectionSchema>;

export const projectMcpGrantSchema = z.object({
  projectId: identifierSchema,
  connectionId: identifierSchema,
  enabled: z.boolean(),
  projectSpaceEnabled: z.boolean(),
  workspacesEnabled: z.boolean(),
  revision: z.number().int().positive(),
  createdBy: identifierSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProjectMcpGrant = z.infer<typeof projectMcpGrantSchema>;

const jsonObjectSchema = z.record(z.string(), z.unknown());
export const discoveredMcpToolSchema = z.object({
  connectionId: identifierSchema,
  connectionLabel: labelSchema,
  serverName: identifierSchema,
  name: identifierSchema,
  ompToolName: identifierSchema,
  description: z.string().nullable(),
  inputSchema: jsonObjectSchema,
  outputSchema: jsonObjectSchema.nullable(),
  readOnly: z.boolean().nullable(),
  destructive: z.boolean().nullable(),
  idempotent: z.boolean().nullable(),
  openWorld: z.boolean().nullable(),
});
export type DiscoveredMcpTool = z.infer<typeof discoveredMcpToolSchema>;

export const mcpAuditEventSchema = z.object({
  id: z.string().uuid(),
  principalId: identifierSchema,
  projectId: identifierSchema.nullable(),
  connectionId: identifierSchema,
  machineId: identifierSchema.nullable(),
  type: z.enum(['connection-start', 'connection-ready', 'connection-offline', 'connection-failure', 'tool-invocation']),
  toolName: identifierSchema.nullable(),
  outcome: z.enum(['started', 'succeeded', 'failed', 'canceled']).nullable(),
  message: z.string().max(1_024).nullable(),
  createdAt: z.string().datetime(),
});
export type McpAuditEvent = z.infer<typeof mcpAuditEventSchema>;

const SecretReferenceCodec = wire.union([
  wire.object({ source: wire.literal('project'), name: wire.string }),
  wire.object({ source: wire.literal('machine'), name: wire.string }),
]);
const EnvironmentBindingCodec = wire.object({ name: wire.string, secret: SecretReferenceCodec });
const HeaderBindingCodec = wire.object({ name: wire.string, secret: SecretReferenceCodec });
const McpSignInCodec = wire.union([
  wire.object({ method: wire.literal('metadata-document') }),
  wire.object({ method: wire.literal('preregistered'), clientId: wire.string, hasSecret: wire.boolean }),
]);
const McpCustomExecutionTargetCodec = wire.union([
  wire.object({ kind: wire.literal('workspace') }),
  wire.object({ kind: wire.literal('machine'), machineId: wire.string }),
]);
export const McpExecutionTargetCodec = wire.union([
  wire.object({ kind: wire.literal('workspace') }),
  wire.object({ kind: wire.literal('machine'), machineId: wire.string }),
  wire.object({ kind: wire.literal('cloud') }),
]);
const McpCustomTransportCodec = wire.union([
  wire.object({ type: wire.literal('stdio'), command: wire.string, args: wire.array(wire.string), cwd: wire.nullable(wire.string), environment: wire.array(EnvironmentBindingCodec) }),
  wire.object({ type: wire.literal('http'), url: wire.string, headers: wire.array(HeaderBindingCodec), signIn: wire.optional(McpSignInCodec) }),
  wire.object({ type: wire.literal('sse'), url: wire.string, headers: wire.array(HeaderBindingCodec), signIn: wire.optional(McpSignInCodec) }),
]);
export const ComposioToolGroupsCodec = wire.object({ readOnly: wire.boolean, write: wire.boolean, destructive: wire.boolean });
export const ComposioToolPolicyCodec = wire.object({
  groups: ComposioToolGroupsCodec,
  allow: wire.array(wire.string),
  deny: wire.array(wire.string),
});
export const McpTransportCodec = wire.union([
  wire.object({ type: wire.literal('stdio'), command: wire.string, args: wire.array(wire.string), cwd: wire.nullable(wire.string), environment: wire.array(EnvironmentBindingCodec) }),
  wire.object({ type: wire.literal('http'), url: wire.string, headers: wire.array(HeaderBindingCodec), signIn: wire.optional(McpSignInCodec) }),
  wire.object({ type: wire.literal('sse'), url: wire.string, headers: wire.array(HeaderBindingCodec), signIn: wire.optional(McpSignInCodec) }),
  wire.object({ type: wire.literal('composio'), toolkit: wire.string, connectedAccountId: wire.string, toolPolicy: ComposioToolPolicyCodec }),
]);
export const McpConnectionDraftCodec = wire.object({
  id: wire.string,
  label: wire.string,
  enabled: wire.boolean,
  target: McpCustomExecutionTargetCodec,
  transport: McpCustomTransportCodec,
  timeoutMs: wire.number,
});
export const McpConnectionScopeCodec = wire.enum(MCP_CONNECTION_SCOPES);
export const McpConnectionViewCodec = wire.object({
  principalId: wire.string,
  scope: McpConnectionScopeCodec,
  id: wire.string,
  label: wire.string,
  enabled: wire.boolean,
  target: McpExecutionTargetCodec,
  transport: McpTransportCodec,
  timeoutMs: wire.number,
  status: wire.enum(['disabled', 'connecting', 'ready', 'offline', 'failed', 'sign-in-required', 'expired']),
  statusMessage: wire.nullable(wire.string),
  statusCheckedAt: wire.nullable(wire.date),
  serverFingerprint: wire.nullable(wire.string),
  serverVersion: wire.nullable(wire.string),
  revision: wire.number,
  createdAt: wire.date,
  updatedAt: wire.date,
});
export const ProjectMcpGrantViewCodec = wire.object({
  projectId: wire.string,
  connectionId: wire.string,
  enabled: wire.boolean,
  projectSpaceEnabled: wire.boolean,
  workspacesEnabled: wire.boolean,
  revision: wire.number,
  createdBy: wire.string,
  createdAt: wire.date,
  updatedAt: wire.date,
});
const JsonObjectCodec = wire.serializable((value): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value), { id: 'gitspace/mcp-json-object/v1', jsonSchema: richObjectJsonSchema });
/** A tool `mcp.discover` found. Its schemas and hints are null in a listing, which holds names and short descriptions
 * only: discovering that one tool (`tool`) reads them. */
export const DiscoveredMcpToolViewCodec = wire.object({
  connectionId: wire.string,
  connectionLabel: wire.string,
  serverName: wire.string,
  name: wire.string,
  ompToolName: wire.string,
  description: wire.nullable(wire.string),
  inputSchema: wire.nullable(JsonObjectCodec),
  outputSchema: wire.nullable(JsonObjectCodec),
  readOnly: wire.nullable(wire.boolean),
  destructive: wire.nullable(wire.boolean),
  idempotent: wire.nullable(wire.boolean),
  openWorld: wire.nullable(wire.boolean),
});
export type McpConnectionRpcView = InputOf<typeof McpConnectionViewCodec>;
export type ProjectMcpGrantRpcView = InputOf<typeof ProjectMcpGrantViewCodec>;
export type DiscoveredMcpToolRpcView = InputOf<typeof DiscoveredMcpToolViewCodec>;
export const ComposioPluginToolkitViewCodec = wire.object({
  slug: wire.string,
  name: wire.string,
  description: wire.nullable(wire.string),
  logoUrl: wire.nullable(wire.string),
  toolsCount: wire.number,
});
export const ComposioPluginToolViewCodec = wire.object({
  slug: wire.string,
  name: wire.string,
  description: wire.nullable(wire.string),
  readOnly: wire.boolean,
  destructive: wire.boolean,
});
export const ComposioPluginCatalogViewCodec = wire.object({
  configured: wire.boolean,
  toolkits: wire.array(ComposioPluginToolkitViewCodec),
});
export const ComposioSetupViewCodec = wire.object({
  configured: wire.boolean,
  source: wire.nullable(wire.enum(['account', 'platform'])),
  updatedAt: wire.nullable(wire.date),
});
export const ComposioPluginAuthorizationViewCodec = wire.object({
  connection: McpConnectionViewCodec,
  redirectUrl: wire.string,
});
export type ComposioPluginToolkitRpcView = InputOf<typeof ComposioPluginToolkitViewCodec>;
export type ComposioPluginToolRpcView = InputOf<typeof ComposioPluginToolViewCodec>;
export type ComposioPluginCatalogRpcView = InputOf<typeof ComposioPluginCatalogViewCodec>;
export type ComposioPluginAuthorizationRpcView = InputOf<typeof ComposioPluginAuthorizationViewCodec>;
export type ComposioSetupRpcView = InputOf<typeof ComposioSetupViewCodec>;

export type McpConnectionDraftInput = InputOf<typeof McpConnectionDraftCodec>;
