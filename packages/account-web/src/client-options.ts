import type { DeviceCapability } from '@gitspace/protocol/device-grant';
import { MCP_GRANT_TTL, sliceRefusal, type SliceCeiling } from '@gitspace/protocol/mcp-slice';

/** Lifetimes an MCP grant can be given where the server sends no ceiling (a server from before Q-M2). */
export const UNCAPPED_GRANT_TTLS: ReadonlyArray<{ value: string; label: string; ms: number | null }> = [
  { value: 'never', label: 'Until revoked', ms: null },
  { value: '7d', label: '7 days', ms: 7 * 86_400_000 },
  { value: '30d', label: '30 days', ms: 30 * 86_400_000 },
  { value: '90d', label: '90 days', ms: 90 * 86_400_000 },
];

/** Lifetimes an MCP grant can be given where the server sends a ceiling: every grant expires, within a year (Q-M2). */
export const MCP_GRANT_TTLS: ReadonlyArray<{ value: string; label: string; ms: number }> = [
  { value: '1d', label: '1 day', ms: MCP_GRANT_TTL.minMs },
  { value: '7d', label: '7 days', ms: 7 * 86_400_000 },
  { value: '30d', label: '30 days', ms: MCP_GRANT_TTL.defaultMs },
  { value: '90d', label: '90 days', ms: 90 * 86_400_000 },
  { value: '1y', label: '1 year', ms: MCP_GRANT_TTL.maxMs },
];

/** Why each capability can't be granted over `projectIds` (null: the whole account) within `ceiling`. Before any
 * project is picked, only the account-level refusals show. */
export function sliceCapabilityRefusals(ceiling: SliceCeiling, projectIds: readonly string[] | null): ReadonlyMap<DeviceCapability, string> {
  const refusals = new Map<DeviceCapability, string>();
  for (const capability of ceiling.capabilities) {
    const reason = projectIds?.length === 0 ? capability.refusal : sliceRefusal({ projectIds, capabilities: [capability.id] }, ceiling);
    if (reason !== null) refusals.set(capability.id, reason);
  }
  return refusals;
}

/** Every capability a client can be granted, as Settings and the OAuth consent page name it. */
export const CLIENT_CAPABILITIES: ReadonlyArray<{ id: DeviceCapability; label: string; description: string }> = [
  { id: 'rpc.read', label: 'Read', description: 'See workspaces, conversations and settings.' },
  { id: 'rpc.write', label: 'Write', description: 'Create and change workspaces, settings and automations.' },
  { id: 'session.prompt', label: 'Talk to agents', description: 'Send agents messages. Answering their questions needs “Decide as you”.' },
  { id: 'fleet.control', label: 'Fleet', description: 'Create, stop, start and destroy machines.' },
  { id: 'deployment.control', label: 'Deployment', description: 'Choose cloud images and launch GitSpace releases. Works only for the whole team.' },
  { id: 'devices.manage', label: 'Device management', description: 'Revoke browsers and clients. Works only for the whole team.' },
  { id: 'account.admin', label: 'Team administration', description: 'Manage provider keys, inference and approval rules. Works only for the whole team, with Write.' },
  { id: 'lifecycle.control', label: 'Lifecycle control', description: 'Approve workspace scripts and browser sites, cancel and recover runs, and retire resources. Works only for the whole team, with Write.' },
  { id: 'operator.decide', label: 'Decide as you', description: 'Answer agents’ questions and approvals, accept requirements, use your Chrome and share links to it, comment and file reports as you, choose which GitHub installs the team keeps, and pause storage.' },
];
