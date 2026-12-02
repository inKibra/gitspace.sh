// Machine profile approvals (docs/TEAMS-DESIGN.md §14, docs/ENVIRONMENT-DESIGN.md §4): Leads propose profiles, Owners
// and Admins approve them, and approving a version approves it for team machines. A personal machine's owner approves
// or declines each profile on their machine; an Admin may decline on any machine. A machine runs a profile version's
// setup only while that version is approved for it. Pure state and decisions; the account worker stores them.
import { z } from 'zod';
import {
  MachineProfileContentSchema, MachineProfileIdSchema, MachineProfileReadinessSchema, MachineProfileSchema, deriveProfileExecutions, type ProjectMachineProfile,
} from './machine-profiles.js';

const versionHashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
/** The account roles that decide here, as `protocol`'s `AccountRole` names them. */
export type ProfileApproverRole = 'owner' | 'admin' | 'member';
const decides = (role: ProfileApproverRole) => role === 'owner' || role === 'admin';

/** A machine as approvals see it: `owner` its person or bot, null for a team machine. */
export interface ProfileMachine { readonly id: string; readonly owner: string | null }
/** A profile's current version. */
export interface ProfileVersionRef { readonly id: string; readonly hash: string }

/** The version of a profile approved for team machines (`team_approved_*`); none until an Owner or Admin approves one. */
export const ProfileTeamApprovalSchema = z.object({ profileId: MachineProfileIdSchema, hash: versionHashSchema, by: z.string().min(1), at: z.number().int() }).strict();
export type ProfileTeamApproval = z.infer<typeof ProfileTeamApprovalSchema>;

/** A decline's reason, as the mock's decline flow takes it. */
export const MACHINE_DECLINE_REASON_MAX = 80;
/** One decision on one machine; the newest per machine and profile counts. An approval names the version it approves.
 * A decline holds for every version until someone allowed to approves there again. */
export const MachineProfileDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ machineId: z.string().min(1), profileId: MachineProfileIdSchema, decision: z.literal('approved'), hash: versionHashSchema, by: z.string().min(1), at: z.number().int() }).strict(),
  z.object({ machineId: z.string().min(1), profileId: MachineProfileIdSchema, decision: z.literal('declined'), hash: versionHashSchema, reason: z.string().trim().min(1).max(MACHINE_DECLINE_REASON_MAX), by: z.string().min(1), at: z.number().int() }).strict(),
]);
export type MachineProfileDecision = z.infer<typeof MachineProfileDecisionSchema>;

/** A profile version on one machine: `approved` (its setup may run), `needs-approval` or `declined`. */
export type ProfileApprovalState = 'approved' | 'needs-approval' | 'declined';

function latestDecision(machineId: string, profileId: string, decisions: readonly MachineProfileDecision[]): MachineProfileDecision | null {
  let latest: MachineProfileDecision | null = null;
  for (const decision of decisions) {
    if (decision.machineId !== machineId || decision.profileId !== profileId) continue;
    if (!latest || decision.at >= latest.at) latest = decision;
  }
  return latest;
}

/** Where `profile`'s current version stands on `machine`. A decline holds across versions. Otherwise a team machine
 * follows the team approval and a personal machine its owner's approval, each of exactly this version. */
export function profileStateOn(machine: ProfileMachine, profile: ProfileVersionRef, decisions: readonly MachineProfileDecision[], teamApproval: ProfileTeamApproval | null): ProfileApprovalState {
  const latest = latestDecision(machine.id, profile.id, decisions);
  if (latest?.decision === 'declined') return 'declined';
  if (machine.owner === null) return teamApproval?.profileId === profile.id && teamApproval.hash === profile.hash ? 'approved' : 'needs-approval';
  return latest?.hash === profile.hash ? 'approved' : 'needs-approval';
}

/** Whether `machine` may run the setup of `profile`'s current version. */
export function mayRunProfileSetup(machine: ProfileMachine, profile: ProfileVersionRef, decisions: readonly MachineProfileDecision[], teamApproval: ProfileTeamApproval | null): boolean {
  return profileStateOn(machine, profile, decisions, teamApproval) === 'approved';
}

/** Who a profile waits on when a workspace first places or runs setup on `machine` (Q-F2): the personal machine's owner,
 * while the current version is neither approved nor declined there. Team machines wait on the team approval, never a
 * machine's owner. */
export function profileMachineAsk(machine: ProfileMachine, profile: ProfileVersionRef, decisions: readonly MachineProfileDecision[]): { machineId: string; profileId: string; hash: string; principals: [string] } | null {
  if (machine.owner === null) return null;
  if (profileStateOn(machine, profile, decisions, null) !== 'needs-approval') return null;
  return { machineId: machine.id, profileId: profile.id, hash: profile.hash, principals: [machine.owner] };
}

/** A machine decision's caller. */
export interface ProfileDecider { readonly principalId: string; readonly accountRole: ProfileApproverRole }

/** Why `actor` may not record `decision` on `machine`, or null. A personal machine's owner approves or declines there;
 * an Owner or Admin may decline on any machine, and on a team machine lift a decline (approval there is the team's). */
export function machineDecisionRefusal(actor: ProfileDecider, machine: ProfileMachine, decision: MachineProfileDecision['decision']): string | null {
  if (machine.owner !== null) {
    if (actor.principalId === machine.owner) return null;
    if (decision === 'declined' && decides(actor.accountRole)) return null;
    return decision === 'approved' ? 'Only the machine\'s owner approves profiles on it' : 'Only the machine\'s owner or an Owner or Admin declines profiles on it';
  }
  return decides(actor.accountRole) ? null : 'Only an Owner or Admin decides profiles on a team machine';
}

/** Whether the account log records a machine decision: every one but a personal machine owner's own. */
export function machineDecisionAudited(actor: ProfileDecider, machine: ProfileMachine): boolean {
  return machine.owner !== actor.principalId;
}

/** A Lead's proposal of a new profile (`profileId` null) or a new version of one, written against version `base`. */
export const ProfileProposalInputSchema = MachineProfileContentSchema.extend({
  profileId: MachineProfileIdSchema.nullable(), base: z.number().int().positive().nullable(),
  name: z.string().trim().min(1).max(80), summary: z.string().trim().max(200), image: z.string().trim().max(200).nullable(), note: z.string().trim().max(200),
}).strict().refine((input) => (input.profileId === null) === (input.base === null), { message: 'A new version names the version it changes; a new profile names none', path: ['base'] });
export type ProfileProposalInput = z.infer<typeof ProfileProposalInputSchema>;
export const ProfileProposalSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('open') }).strict(),
  z.object({ status: z.literal('approved'), decidedBy: z.string().min(1), decidedAt: z.number().int(), hash: versionHashSchema }).strict(),
  z.object({ status: z.literal('declined'), decidedBy: z.string().min(1), decidedAt: z.number().int(), reason: z.string().trim().min(1).max(200) }).strict(),
]).and(z.object({ id: z.string().min(1), by: z.string().min(1), at: z.number().int(), input: ProfileProposalInputSchema }));
export type ProfileProposal = z.infer<typeof ProfileProposalSchema>;

/** Why someone with these project roles across the account may not propose: proposing is a Lead's, in any project. */
export function profileProposalRefusal(projectRoleIds: readonly string[]): string | null {
  return projectRoleIds.includes('lead') ? null : 'Only a project Lead proposes machine profiles';
}

/** Why `role` may not make `decision` on `proposal`, or null: Owners and Admins decide open proposals; a decline gives a
 * reason. */
export function profileProposalDecisionRefusal(role: ProfileApproverRole, proposal: ProfileProposal, decision: 'approve' | 'decline', reason: string | null): string | null {
  if (!decides(role)) return 'Only an Owner or Admin decides profile proposals';
  if (proposal.status !== 'open') return `This proposal was already ${proposal.status}`;
  if (decision === 'decline' && !reason?.trim()) return 'A decline gives a reason';
  return null;
}

/** Whether the profile moved past the version the proposal changes, so the proposal is shown against `current`. */
export function profileProposalStale(proposal: ProfileProposal, current: number | null): boolean {
  return proposal.input.base !== current;
}

/** The team approval an approved proposal (or an Owner or Admin's own save) gives the version it saved (Q-F1). */
export function teamApprovalOfSave(profileId: string, hash: string, by: string, at: number): ProfileTeamApproval {
  return ProfileTeamApprovalSchema.parse({ profileId, hash, by, at });
}

/** A proposal as the library lists it, with `hash`, the `machineProfileHash` of its content, which an approval's
 * passkey confirms. */
export const ProfileProposalViewSchema = ProfileProposalSchema.and(z.object({ hash: versionHashSchema }));
export type ProfileProposalView = z.infer<typeof ProfileProposalViewSchema>;
/** The library: its profiles, each machine's readiness, the version of each profile approved for team machines (a
 * profile with none is absent), the proposals, newest first, and the latest decision per machine and profile. */
export const MachineProfilesViewSchema = z.object({
  profiles: z.array(MachineProfileSchema), readiness: z.array(MachineProfileReadinessSchema),
  teamApprovals: z.array(ProfileTeamApprovalSchema), proposals: z.array(ProfileProposalViewSchema), decisions: z.array(MachineProfileDecisionSchema),
}).strict();
export type MachineProfilesView = z.infer<typeof MachineProfilesViewSchema>;

/** A decision on one machine as its caller sends it: `hash`, the profile's current version, which an approval approves
 * and a passkey confirms; a decline gives a reason, which an approval has none of. */
export const MachineProfileDecisionInputSchema = z.object({
  machineId: z.string().min(1), profileId: MachineProfileIdSchema, hash: versionHashSchema, decision: z.enum(['approved', 'declined']),
  reason: z.string().trim().min(1).max(MACHINE_DECLINE_REASON_MAX).optional(),
}).strict().refine((input) => (input.decision === 'declined') === (input.reason !== undefined), { message: 'A decline gives a reason, and an approval none', path: ['reason'] });
export type MachineProfileDecisionInput = z.infer<typeof MachineProfileDecisionInputSchema>;

/** The execution hashes `machine` may claim among `profiles`' checks and setup (`LifecycleTransitionFacts.
 * profileApprovals`): those of each profile whose current version `mayRunProfileSetup` approves there. */
export async function profileApprovalsOn(machine: ProfileMachine, profiles: readonly ProjectMachineProfile[], decisions: readonly MachineProfileDecision[], teamApprovals: readonly ProfileTeamApproval[]): Promise<Record<string, true>> {
  const approved: Record<string, true> = {};
  for (const profile of profiles) {
    const team = teamApprovals.find((entry) => entry.profileId === profile.id) ?? null;
    if (!mayRunProfileSetup(machine, profile, decisions, team)) continue;
    for (const execution of await deriveProfileExecutions(profile)) approved[execution.hash] = true;
  }
  return approved;
}
