// The slice of a person's own permissions an MCP client may be granted (TEAMS-DESIGN §8). A client acts as its person,
// so its slice never exceeds that person's roles: projects they reach, and capabilities their roles make useful. Pure:
// the vault refuses a grant above the ceiling and the consent page renders the same ceiling.
import { deviceCapabilitySchema, type DeviceCapability } from './device-grant.js';
import { accountRoleName, whyAccount, whyProject, type AccountRole, type ProjectAction, type ProjectRole } from './teams.js';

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

export function sliceCeiling(input: { accountRole: AccountRole; memberships: readonly SliceMembership[] }): SliceCeiling {
  const roleName = accountRoleName(input.accountRole);
  const team = whyAccount(input.accountRole, 'account.team') === null;
  return {
    accountRole: input.accountRole,
    wholeAccount: team ? null : `Your account role (${roleName}) can't grant the whole account: pick projects`,
    projects: input.memberships.map((membership) => ({ id: membership.projectId, name: membership.projectName, roleName: membership.role.name })),
    capabilities: deviceCapabilitySchema.options.map((id) => {
      const need = CAPABILITY_NEED[id];
      const byProject: Record<string, string | null> = {};
      for (const membership of input.memberships) {
        byProject[membership.projectId] = need?.kind === 'project' && !need.actions.some((action) => membership.role.allowed.has(action))
          ? whyProject(membership.role, membership.projectName, need.actions[0])
          : null;
      }
      const refusal = need?.kind === 'account' && !team ? `Your account role (${roleName}) can't grant ${id}: only Owners and Admins can` : null;
      return { id, refusal, byProject };
    }),
  };
}

/** Null when `slice` is within `ceiling`, else the first reason it is not. A project capability is refused only when
 * every project in the slice refuses it: in the others, the role gate narrows it at call time. */
export function sliceRefusal(slice: McpSlice, ceiling: SliceCeiling): string | null {
  if (slice.projectIds === null && ceiling.wholeAccount !== null) return ceiling.wholeAccount;
  const reachable = new Set(ceiling.projects.map((project) => project.id));
  const unreachable = slice.projectIds?.find((projectId) => !reachable.has(projectId));
  if (unreachable !== undefined) return `Your account role (${accountRoleName(ceiling.accountRole)}) can't reach ${unreachable}: you’re not a member of it`;
  const projectIds = slice.projectIds ?? [...reachable];
  for (const id of slice.capabilities) {
    const capability = ceiling.capabilities.find((entry) => entry.id === id);
    if (!capability) continue;
    if (capability.refusal !== null) return capability.refusal;
    if (CAPABILITY_NEED[id]?.kind !== 'project') continue;
    if (projectIds.length === 0) return `You’re not a member of any project, so you can't grant ${id}`;
    const reasons = projectIds.map((projectId) => capability.byProject[projectId] ?? null);
    if (reasons.every((reason) => reason !== null)) return reasons.join('; ');
  }
  return null;
}
