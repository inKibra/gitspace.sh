import { mcpAccessResultSchema, type McpAccessResult } from '@gitspace/protocol/mcp-access';
import { RPC_DEVICE_HEADER, STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import type { McpWay } from '@gitspace/protocol/mcp-way';
import { currentDevice } from './device-session.js';
import { accountHandleFromUrl } from './browser-enrollment.js';
import { prepareClientInvite, signDeviceRequest, type ClientDraft } from './device.js';

/** A token connection to create, or a connection's new slice. `inviteId` names its client invitation, which an
 * `mcp-token.create` (create) or `mcp-client.slice` (a slice that widens) step-up targets; `stepUp` is that step-up's
 * proof, needed when a created connection has a capability in `MCP_STEP_UP_CAPABILITIES` or an edit widens. `way`: how it
 * works with GitSpace; left out for a bot's client secret, which is made without that choice. */
export type McpAccessDraft = ClientDraft & { inviteId: string; stepUp: string | null; way?: McpWay };
export type McpAccessValue = Extract<McpAccessResult, { status: 'ok' }>['value'];
/** `bot`: a bot the caller manages, whose sign-ins the request reads or changes; `create` for a bot makes a client
 * secret. Rotating a client secret takes a `bot.client-secret` step-up naming the bot and the connection (`stepUp`). */
export type McpAccessRequest = { bot?: string } & (
  | { operation: 'status' }
  | { operation: 'create'; expectedRevision: number; draft: McpAccessDraft }
  | { operation: 'rotate' | 'disable'; expectedRevision: number; connectionId: string; stepUp?: string | null }
  | { operation: 'regrant'; expectedRevision: number; connectionId: string; draft: McpAccessDraft });
export interface McpAccessActions {
  canManageMcp: boolean;
  canCreateMcp: boolean;
  onMcpStatus: () => Promise<McpAccessValue>;
  onMcpCreate: (expectedRevision: number, draft: McpAccessDraft) => Promise<McpAccessValue>;
  onMcpRotate: (expectedRevision: number, connectionId: string) => Promise<McpAccessValue>;
  onMcpDisable: (expectedRevision: number, connectionId: string) => Promise<McpAccessValue>;
  /** Reissues the connection's client with `draft`'s slice; its token or OAuth sign-in keeps working. */
  onMcpRegrant: (expectedRevision: number, connectionId: string, draft: McpAccessDraft) => Promise<McpAccessValue>;
}

export async function requestMcpAccess(request: McpAccessRequest): Promise<McpAccessValue> {
  const device = await currentDevice();
  if (!device) throw new Error('This browser is not enrolled');
  const pageUrl = new URL(window.location.href);
  const url = new URL(`/v1/mcp-access/${request.operation}`, accountHandleFromUrl(pageUrl) ? pageUrl.origin : device.enrollUrl);
  const bot = request.bot ?? null;
  const owner = bot === null ? { userId: device.userId } : { userId: device.userId, principalId: bot };
  const body = JSON.stringify(request.operation === 'status' ? owner
    : request.operation === 'create' ? { ...owner, expectedRevision: request.expectedRevision, label: request.draft.label, invite: await prepareClientInvite(device, request.draft, request.draft.inviteId, bot), way: request.draft.way, ...(bot === null ? {} : { kind: 'client-secret' }) }
    : request.operation === 'regrant' ? { ...owner, expectedRevision: request.expectedRevision, connectionId: request.connectionId, invite: await prepareClientInvite(device, request.draft, request.draft.inviteId, bot), way: request.draft.way }
    : { ...owner, expectedRevision: request.expectedRevision, connectionId: request.connectionId });
  const signature = await signDeviceRequest(device, { method: 'POST', path: url.pathname, body: new TextEncoder().encode(body) });
  const stepUp = request.operation === 'create' || request.operation === 'regrant' ? request.draft.stepUp : request.operation === 'status' ? null : request.stepUp ?? null;
  const response = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'x-gitspace-user': device.userId, [RPC_DEVICE_HEADER]: signature, ...(stepUp ? { [STEP_UP_HEADER]: stepUp } : {}) }, body });
  const result = mcpAccessResultSchema.parse(await response.json());
  if (result.status === 'error') throw new Error(result.error.message);
  if (!response.ok) throw new Error('MCP access request failed');
  return result.value;
}
