// The team's machine profile library (environment map §4e, approvals map §4i). The procedure policy has checked the
// caller: everyone in the account reads it, Owners and Admins (`account.resources`) save, remove and decide proposals,
// and anyone may call propose, which is a Lead's of any project (checked here). A save, an approved proposal and
// approveForTeam spend the caller's passkey (`PROCEDURE_STEP_UP`, `machine-profile.approve`) and approve the version
// for team machines. A machine decision is its owner's on a personal machine, or an Owner's or Admin's decline on any
// machine (checked here against the machine); approving takes the passkey (`machine-profile.machine`). Each writes its
// own `machine-profile.*` audit row, except a personal machine owner's own decision; removing is the RPC layer's.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import type { AuditDetail, DirectAuditAction } from '@gitspace/protocol/audit';
import { machineDecisionAudited, MachineProfileSaveSchema, machineProfileHash, profileProposalRefusal } from '@gitspace/protocol-environment';
import {
  approveMachineProfileForTeamContract, approveMachineProfileProposalContract, declineMachineProfileProposalContract, decideMachineProfileOnMachineContract, listMachineProfilesContract,
  proposeMachineProfileContract, removeMachineProfileContract, saveMachineProfileContract,
} from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';
import type { AuditConfirmation } from './audit-batch.js';
import type { ProjectViewer } from './project-authority.js';
import { appendAuditBestEffort } from './turn-starters.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function machineProfileCloudProcedures(env: Env, userId: string, viewer: ProjectViewer, through: { via: string | null; viaDevice: string | null }, confirmation: AuditConfirmation | null) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const vault = accountObject(env.CREDENTIALS, userId);
  const audit = (action: Extract<DirectAuditAction, `machine-profile.${string}`>, detail: AuditDetail) =>
    appendAuditBestEffort(env, { actor: viewer.principalId, action, subject: null, projectId: null, detail, ...(confirmation ?? through) });
  const resolveRow = (proposalId: string, resolution: string) => vault.resolveAttention({ subjectKey: `machine-profile:${proposalId}`, by: viewer.principalId, resolution });

  const list = server.implement(listMachineProfilesContract).handler(async ({ errors }) => {
    try { return ok(await catalog.machineProfiles()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list machine profiles', message: message(error) })); }
  });
  /** An Owner's or Admin's save approves the version it leaves current for team machines. */
  const save = server.implement(saveMachineProfileContract).handler(async ({ input, errors }) => {
    try {
      const { hash, ...write } = MachineProfileSaveSchema.parse(input);
      const actual = await machineProfileHash(write);
      if (actual !== hash) throw new Error(`This version's content hash is ${actual}, not ${hash}; confirm that hash`);
      const profile = await catalog.saveMachineProfile(write, viewer.principalId, viewer.principalId);
      await audit('machine-profile.team-approve', { profile: profile.name, profileId: profile.id, n: String(profile.versions[0]?.n ?? 0) });
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'save machine profile', message: message(error) })); }
  });
  const remove = server.implement(removeMachineProfileContract).handler(async ({ input, errors }) => {
    try {
      const open = await catalog.removeMachineProfile(input.id);
      if (open === null) throw new Error(`No machine profile is named ${input.id}`);
      for (const proposalId of open) await resolveRow(proposalId, 'profile removed');
      await vault.resolveProfileMachineRows({ profileId: input.id, by: viewer.principalId, resolution: 'profile removed' });
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'remove machine profile', message: message(error) })); }
  });
  const propose = server.implement(proposeMachineProfileContract).handler(async ({ input, errors }) => {
    try {
      const refusal = profileProposalRefusal(await accountObject(env.USER_PROJECTS, userId).projectRoleIds(viewer));
      if (refusal) throw new Error(refusal);
      const proposal = await catalog.proposeMachineProfile(input, viewer.principalId);
      await audit('machine-profile.propose', { profile: proposal.input.name, proposal: proposal.id, ...(proposal.input.profileId === null ? {} : { profileId: proposal.input.profileId, base: String(proposal.input.base) }) });
      await vault.raiseProfileProposal({ proposalId: proposal.id, profileId: proposal.input.profileId, name: proposal.input.name, base: proposal.input.base, note: proposal.input.note, by: proposal.by });
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'propose machine profile', message: message(error) })); }
  });
  const approve = server.implement(approveMachineProfileProposalContract).handler(async ({ input, errors }) => {
    try {
      const { proposal, profile } = await catalog.approveMachineProfileProposal({ ...input, decider: viewer });
      await audit('machine-profile.approve', { profile: profile.name, profileId: profile.id, proposal: proposal.id, n: String(profile.versions[0]?.n ?? 0), by: proposal.by });
      await resolveRow(proposal.id, 'approved');
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'approve machine profile proposal', message: message(error) })); }
  });
  /** A decline gives a reason, which the proposer is told in a notice. */
  const decline = server.implement(declineMachineProfileProposalContract).handler(async ({ input, errors }) => {
    try {
      const proposal = await catalog.declineMachineProfileProposal({ ...input, decider: viewer });
      const reason = proposal.status === 'declined' ? proposal.reason : input.reason;
      await audit('machine-profile.decline', { profile: proposal.input.name, proposal: proposal.id, reason });
      await resolveRow(proposal.id, 'declined');
      await vault.leaveProfileDeclinedNotice({ principalId: proposal.by, actor: viewer.principalId, name: proposal.input.name, reason });
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'decline machine profile proposal', message: message(error) })); }
  });
  const approveForTeam = server.implement(approveMachineProfileForTeamContract).handler(async ({ input, errors }) => {
    try {
      const profile = await catalog.approveMachineProfileForTeam(input.id, input.hash, viewer.principalId);
      await audit('machine-profile.team-approve', { profile: profile.name, profileId: profile.id, n: String(profile.versions[0]?.n ?? 0) });
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'approve machine profile for team machines', message: message(error) })); }
  });
  /** The decision ends the owner's row for the machine and profile, whoever decided. */
  const machineDecision = server.implement(decideMachineProfileOnMachineContract).handler(async ({ input, errors }) => {
    try {
      const decided = await catalog.decideMachineProfile(input, viewer);
      if (machineDecisionAudited(viewer, decided.machine)) {
        const detail = { profile: decided.profile, profileId: decided.profileId, n: String(decided.n), machine: decided.label, machineId: input.machineId };
        if (input.decision === 'declined') await audit('machine-profile.machine-decline', { ...detail, reason: input.reason ?? null });
        else await audit('machine-profile.machine-approve', detail);
      }
      await vault.resolveAttention({ subjectKey: `profile-machine:${input.machineId}:${input.profileId}`, by: viewer.principalId, resolution: input.decision });
      return ok(await catalog.machineProfiles());
    } catch (error) { return err(errors.OperationFailed({ operation: 'decide machine profile on machine', message: message(error) })); }
  });
  return { list, save, remove, propose, approve, decline, approveForTeam, machineDecision };
}
