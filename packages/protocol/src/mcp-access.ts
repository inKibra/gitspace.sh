import { z } from 'zod';
import { deviceCapabilitySchema, deviceScopeSchema, signedDeviceInviteSchema } from './device-grant.js';
import { mcpOAuthClientViewSchema } from './mcp-authorization.js';
import { sliceCeilingSchema } from './mcp-slice.js';
import { mcpWaySchema } from './mcp-way.js';

/** Browser-only credential setup, deliberately outside the MCP/RPC tool catalog. An account has any number of MCP
 * connections, each its own client device with its own bearer token, scope and capabilities. `principalId` names a bot
 * the caller manages (TEAMS-DESIGN §10): the request reads or changes that bot's sign-ins instead of the caller's own. */
export const mcpAccessStatusRequestSchema = z.object({ userId: z.string().min(1), principalId: z.string().min(1).max(128).optional() }).strict();
const mcpAccessChangeSchema = mcpAccessStatusRequestSchema.extend({ expectedRevision: z.number().int().nonnegative() }).strict();
/** `kind`: `token` (a bearer shown once) for the caller's own connection; `client-secret` (a client id and a secret shown
 * once, exchanged with `grant_type=client_credentials` for one-hour access tokens) for a bot's headless client. */
export const mcpAccessCreateRequestSchema = mcpAccessChangeSchema.extend({ label: z.string().trim().min(1).max(80), invite: signedDeviceInviteSchema, kind: z.enum(['token', 'client-secret']).default('token'), way: mcpWaySchema.optional() }).strict();
/** Rotate, disable or edit one connection. */
export const mcpAccessConnectionRequestSchema = mcpAccessChangeSchema.extend({ connectionId: z.string().min(1) }).strict();
/** Edit a connection's slice: `invite` is the new client grant, issued to a new device under the same connection; `way`,
 * when given, how it works from now on. */
export const mcpAccessRegrantRequestSchema = mcpAccessConnectionRequestSchema.extend({ invite: signedDeviceInviteSchema, way: mcpWaySchema.optional() }).strict();
export const mcpConnectionViewSchema = z.object({
  connectionId: z.string(),
  label: z.string(),
  /** How the client signs in: a bearer token, OAuth from the consent page, or a client id and secret. */
  kind: z.enum(['token', 'oauth', 'client-secret']),
  /** A client secret's client id (`gsc_…`); null for the other kinds. */
  clientId: z.string().nullable(),
  /** Its client grant is current: not revoked, expired, or orphaned by a revoked issuer. */
  active: z.boolean(),
  deviceId: z.string(),
  scope: deviceScopeSchema.nullable(),
  capabilities: z.array(deviceCapabilitySchema),
  expiresAt: z.number().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** A connection an MCP client made through OAuth: who it is and where its authorization went. Null for a token
   * connection added in Settings (and from a vault that predates OAuth). Rotating does not apply to it. */
  oauth: z.object({ client: mcpOAuthClientViewSchema, redirectHost: z.string() }).strict().nullable().default(null),
  /** How it works with GitSpace; null for one from before there was a choice, which gets every tool it may use. */
  way: mcpWaySchema.nullable().default(null),
}).strict();
export const mcpAccessViewSchema = z.object({
  /** Advances with every change to any connection. */
  revision: z.number().int().nonnegative(),
  endpoint: z.string().url(),
  connections: z.array(mcpConnectionViewSchema),
  /** The most the asking person (or the bot named) may grant (`sliceCeiling`); absent from a server that predates it. */
  ceiling: sliceCeilingSchema.optional(),
}).strict();
export const mcpAccessResultSchema = z.discriminatedUnion('status', [
  /** `token` and its `connectionId` only right after a create or rotate: the bearer, or a client secret's secret, is
   * shown once. */
  z.object({ status: z.literal('ok'), value: mcpAccessViewSchema.extend({ token: z.string().optional(), connectionId: z.string().optional() }).strict() }).strict(),
  z.object({ status: z.literal('error'), error: z.object({ code: z.string(), message: z.string() }).strict() }).strict(),
]);
export type McpConnectionView = z.infer<typeof mcpConnectionViewSchema>;
export type McpConnectionKind = McpConnectionView['kind'];
export type McpAccessView = z.infer<typeof mcpAccessViewSchema>;
export type McpAccessResult = z.infer<typeof mcpAccessResultSchema>;
export type McpAccessOperation = 'status' | 'create' | 'rotate' | 'disable' | 'regrant';
