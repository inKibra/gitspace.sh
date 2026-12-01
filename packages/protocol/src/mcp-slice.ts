// The slice of a person's own permissions an MCP client may be granted (TEAMS-DESIGN §8). A client acts as its person,
// so its slice never exceeds that person's roles: projects they reach, and capabilities their roles make useful. Pure:
// the vault refuses a grant above the ceiling and the consent page renders the same ceiling.
import { z } from 'zod';
import { deviceCapabilitySchema, scopeContains, type DeviceCapability, type DeviceScope } from './device-grant.js';
import { ACCOUNT_ROLES, accountRoleName, whyAccount, whyProject, type AccountRole, type ProjectAction, type ProjectRole } from './teams.js';

/** A project the person reaches, with their role there (Lead for an Owner, who leads every project). */
export interface SliceMembership {
  readonly projectId: string;
  readonly projectName: string;
  readonly role: ProjectRole;
}

/** What a capability needs: an account role of Owner or Admin, a project action (any one of several) in at least one
 * of the slice's projects, or nothing beyond membership. */
type CapabilityNeed = { readonly kind: 'account' } | { readonly kind: 'project'; readonly actions: readonly ProjectAction[] } | null;

const CAPABILITY_NEED: Readonly<Record<DeviceCapability, CapabilityNeed>> = {
  'rpc.read': null,
  'rpc.write': { kind: 'project', actions: ['workspace.claim'] },
  'session.prompt': { kind: 'project', actions: ['workspace.claim'] },
  'operator.decide': { kind: 'project', actions: ['phase.code', 'workspace.claim'] },
  'lifecycle.control': { kind: 'project', actions: ['environment.approve'] },
  'fleet.control': { kind: 'account' },
  'devices.manage': { kind: 'account' },
  'deployment.control': { kind: 'account' },
  'account.admin': { kind: 'account' },
};

export interface SliceCapabilityCeiling {
  readonly id: DeviceCapability;
  /** Why no slice may hold it, for an account-level capability; null otherwise. */
  readonly refusal: string | null;
  /** Per reachable project: why the person's role there makes it useless, or null when it allows it. */
  readonly byProject: Readonly<Record<string, string | null>>;
}

export interface SliceCeiling {
  readonly accountRole: AccountRole;
  /** Whose ceiling this is when not the asking person's: a bot's name, which the refusals name. */
  readonly holder?: string;
  /** Why whole-account scope is refused (Members pick projects), or null. */
  readonly wholeAccount: string | null;
  readonly projects: readonly { readonly id: string; readonly name: string; readonly roleName: string }[];
  readonly capabilities: readonly SliceCapabilityCeiling[];
}

/** A requested slice: `projectIds` null is the whole account. */
export interface McpSlice {
  readonly projectIds: readonly string[] | null;
  readonly capabilities: readonly DeviceCapability[];
}

/** `holder`: a bot whose ceiling this is, named in the refusals in place of "you". */
export function sliceCeiling(input: { accountRole: AccountRole; memberships: readonly SliceMembership[]; holder?: string }): SliceCeiling {
  const roleName = accountRoleName(input.accountRole);
  const team = whyAccount(input.accountRole, 'account.team') === null;
  const whose = input.holder === undefined ? 'Your' : `${input.holder}’s`;
  return {
    accountRole: input.accountRole,
    ...(input.holder === undefined ? {} : { holder: input.holder }),
    wholeAccount: team ? null : `${whose} account role (${roleName}) can't grant the whole account: pick projects`,
    projects: input.memberships.map((membership) => ({ id: membership.projectId, name: membership.projectName, roleName: membership.role.name })),
    capabilities: deviceCapabilitySchema.options.map((id) => {
      const need = CAPABILITY_NEED[id];
      const byProject: Record<string, string | null> = {};
      for (const membership of input.memberships) {
        byProject[membership.projectId] = need?.kind === 'project' && !need.actions.some((action) => membership.role.allowed.has(action))
          ? whyProject(membership.role, membership.projectName, need.actions[0], input.holder)
          : null;
      }
      const refusal = need?.kind === 'account' && !team ? `${whose} account role (${roleName}) can't grant ${id}: only Owners and Admins can` : null;
      return { id, refusal, byProject };
    }),
  };
}

/** Null when `slice` is within `ceiling`, else the first reason it is not. A project capability is refused only when
 * every project in the slice refuses it: in the others, the role gate narrows it at call time. A whole-account slice
 * of someone in no project yet is judged by the role gate alone: it reaches the projects they make or join later. */
export function sliceRefusal(slice: McpSlice, ceiling: SliceCeiling): string | null {
  if (slice.projectIds === null && ceiling.wholeAccount !== null) return ceiling.wholeAccount;
  const reachable = new Set(ceiling.projects.map((project) => project.id));
  const unreachable = slice.projectIds?.find((projectId) => !reachable.has(projectId));
  if (unreachable !== undefined) {
    const whose = ceiling.holder === undefined ? 'Your' : `${ceiling.holder}’s`;
    return `${whose} account role (${accountRoleName(ceiling.accountRole)}) can't reach ${unreachable}: ${ceiling.holder === undefined ? 'you’re not' : `${ceiling.holder} isn’t`} a member of it`;
  }
  const projectIds = slice.projectIds ?? [...reachable];
  for (const id of slice.capabilities) {
    const capability = ceiling.capabilities.find((entry) => entry.id === id);
    if (!capability) continue;
    if (capability.refusal !== null) return capability.refusal;
    if (CAPABILITY_NEED[id]?.kind !== 'project' || (slice.projectIds === null && projectIds.length === 0)) continue;
    if (projectIds.length === 0) return `Pick at least one project to grant ${id}`;
    const reasons = projectIds.map((projectId) => capability.byProject[projectId] ?? null);
    if (reasons.every((reason) => reason !== null)) return reasons.join('; ');
  }
  return null;
}

/** The ceiling as the consent view and `mcp-access status` send it; a server that predates ceilings sends none. */
export const sliceCeilingSchema: z.ZodType<SliceCeiling> = z.object({
  accountRole: z.enum(ACCOUNT_ROLES),
  holder: z.string().optional(),
  wholeAccount: z.string().nullable(),
  projects: z.array(z.object({ id: z.string(), name: z.string(), roleName: z.string() }).strict()),
  capabilities: z.array(z.object({ id: deviceCapabilitySchema, refusal: z.string().nullable(), byProject: z.record(z.string(), z.string().nullable()) }).strict()),
}).strict();

const DAY_MS = 86_400_000;
/** Every MCP grant expires within a year (Q-M2). The picker offers one day to one year, thirty days unless the person
 * picks otherwise; the vault enforces only the cap. */
export const MCP_GRANT_TTL = { minMs: DAY_MS, maxMs: 365 * DAY_MS, defaultMs: 30 * DAY_MS } as const;

/** Null when a client grant of `scope`, `capabilities` and `grantTtlMs` is within `ceiling` and expires in time, else why
 * not. A workspace scope is no slice: MCP grants cover the account or its projects. */
export function mcpGrantRefusal(grant: { scope: DeviceScope; capabilities: readonly DeviceCapability[]; grantTtlMs: number | null }, ceiling: SliceCeiling): string | null {
  if (grant.grantTtlMs === null || grant.grantTtlMs > MCP_GRANT_TTL.maxMs) return 'An MCP client grant needs an expiry, at most 1 year away';
  if (grant.scope.kind === 'workspace') return 'An MCP client grant covers the account or its projects, not one workspace';
  return sliceRefusal({ projectIds: sliceProjectIds(grant.scope), capabilities: grant.capabilities }, ceiling);
}

/** A grant's projects: null for the whole account, none for a workspace scope. */
export function sliceProjectIds(scope: DeviceScope): readonly string[] | null {
  return scope.kind === 'user' ? null : scope.kind === 'project' ? [scope.projectId] : scope.kind === 'projects' ? scope.projectIds : [];
}

/** A client grant as an edit compares it: `expiresAt` null is until revoked. */
export interface SliceGrant {
  readonly scope: DeviceScope;
  readonly capabilities: readonly DeviceCapability[];
  readonly expiresAt: number | null;
}

/** Whether editing a client's slice from `current` to `next` grants more: a project or capability it did not have, or a
 * later expiry. Widening needs a passkey; narrowing does not (Q-M4). */
export function sliceWidens(current: SliceGrant, next: SliceGrant): boolean {
  if (!scopeContains(current.scope, next.scope)) return true;
  if (next.capabilities.some((capability) => !current.capabilities.includes(capability))) return true;
  return current.expiresAt !== null && (next.expiresAt === null || next.expiresAt > current.expiresAt);
}
