import { describe, expect, test } from 'bun:test';
import {
  ProfileProposalInputSchema, ProfileProposalSchema, machineDecisionAudited, machineDecisionRefusal, mayRunProfileSetup, profileMachineAsk,
  profileProposalDecisionRefusal, profileProposalRefusal, profileProposalStale, profileStateOn, teamApprovalOfSave,
  type MachineProfileDecision, type ProfileProposal,
} from '../src/index.js';

const v1 = { id: 'web', hash: `sha256:${'1'.repeat(64)}` };
const v2 = { id: 'web', hash: `sha256:${'2'.repeat(64)}` };
const team = { id: 'm-team', owner: null };
const ada = { id: 'm-ada', owner: 'ada' };
const approve = (machineId: string, hash: string, at: number): MachineProfileDecision => ({ machineId, profileId: 'web', decision: 'approved', hash, by: 'ada', at });
const decline = (machineId: string, hash: string, at: number): MachineProfileDecision => ({ machineId, profileId: 'web', decision: 'declined', hash, reason: 'Not on my laptop', by: 'ada', at });
const content = { checks: [{ label: 'bun', command: 'bun --version', install: 'see bun.sh' }], setup: 'echo setup\n', teardown: '' };
const proposal = (over: Partial<ProfileProposal> = {}): ProfileProposal => ProfileProposalSchema.parse({
  status: 'open', id: 'p1', by: 'lead', at: 1, input: { ...content, profileId: 'web', base: 1, name: 'Web', summary: '', image: null, note: '' }, ...over,
});

describe('machine profile approvals', () => {
  test('a team machine follows the team approval of exactly the current version', () => {
    expect(profileStateOn(team, v1, [], null)).toBe('needs-approval');
    const approval = teamApprovalOfSave('web', v1.hash, 'admin', 1);
    expect(profileStateOn(team, v1, [], approval)).toBe('approved');
    expect(mayRunProfileSetup(team, v1, [], approval)).toBe(true);
    // A personal machine is not approved by the team approval.
    expect(profileStateOn(ada, v1, [], approval)).toBe('needs-approval');
    expect(mayRunProfileSetup(ada, v1, [], approval)).toBe(false);
    // A team machine never asks a machine owner.
    expect(profileMachineAsk(team, v1, [])).toBeNull();
  });

  test('a personal machine follows its owner\'s approval, asked when no decision covers the version', () => {
    expect(profileMachineAsk(ada, v1, [])).toEqual({ machineId: 'm-ada', profileId: 'web', hash: v1.hash, principals: ['ada'] });
    const decisions = [approve('m-ada', v1.hash, 1)];
    expect(profileStateOn(ada, v1, decisions, null)).toBe('approved');
    expect(profileMachineAsk(ada, v1, decisions)).toBeNull();
    // Another machine's approval does not count here.
    expect(profileStateOn({ id: 'm-other', owner: 'ada' }, v1, decisions, null)).toBe('needs-approval');
  });

  test('a new version needs approval again, on team and personal machines', () => {
    const approval = teamApprovalOfSave('web', v1.hash, 'admin', 1);
    expect(profileStateOn(team, v2, [], approval)).toBe('needs-approval');
    const decisions = [approve('m-ada', v1.hash, 1)];
    expect(profileStateOn(ada, v2, decisions, null)).toBe('needs-approval');
    expect(profileMachineAsk(ada, v2, decisions)).toMatchObject({ hash: v2.hash, principals: ['ada'] });
  });

  test('a decline sticks across versions until allowed again', () => {
    const declined = [approve('m-ada', v1.hash, 1), decline('m-ada', v1.hash, 2)];
    expect(profileStateOn(ada, v1, declined, null)).toBe('declined');
    expect(profileStateOn(ada, v2, declined, null)).toBe('declined');
    expect(profileMachineAsk(ada, v2, declined)).toBeNull();
    expect(profileStateOn(ada, v2, [...declined, approve('m-ada', v2.hash, 3)], null)).toBe('approved');
    // A team machine's decline holds over the team approval; an Admin lifting it restores the team approval.
    const approval = teamApprovalOfSave('web', v2.hash, 'admin', 1);
    expect(profileStateOn(team, v2, [decline('m-team', v1.hash, 2)], approval)).toBe('declined');
    expect(mayRunProfileSetup(team, v2, [decline('m-team', v1.hash, 2)], approval)).toBe(false);
    expect(profileStateOn(team, v2, [decline('m-team', v1.hash, 2), approve('m-team', v1.hash, 3)], approval)).toBe('approved');
  });

  test('only the owner approves on a personal machine; an Admin declines on any machine', () => {
    const owner = { principalId: 'ada', accountRole: 'member' as const };
    const admin = { principalId: 'bo', accountRole: 'admin' as const };
    const member = { principalId: 'cy', accountRole: 'member' as const };
    expect(machineDecisionRefusal(owner, ada, 'approved')).toBeNull();
    expect(machineDecisionRefusal(owner, ada, 'declined')).toBeNull();
    expect(machineDecisionRefusal(admin, ada, 'approved')).toBe('Only the machine\'s owner approves profiles on it');
    expect(machineDecisionRefusal(admin, ada, 'declined')).toBeNull();
    expect(machineDecisionRefusal(member, ada, 'declined')).not.toBeNull();
    expect(machineDecisionRefusal(admin, team, 'declined')).toBeNull();
    expect(machineDecisionRefusal(member, team, 'declined')).toBe('Only an Owner or Admin decides profiles on a team machine');
    // The owner's own decisions are not audited; an Admin's are.
    expect(machineDecisionAudited(owner, ada)).toBe(false);
    expect(machineDecisionAudited(admin, ada)).toBe(true);
    expect(machineDecisionAudited(admin, team)).toBe(true);
  });

  test('Leads propose; Owners and Admins decide open proposals, a decline with a reason', () => {
    expect(profileProposalRefusal(['engineer', 'lead'])).toBeNull();
    expect(profileProposalRefusal(['engineer'])).toBe('Only a project Lead proposes machine profiles');
    expect(profileProposalDecisionRefusal('admin', proposal(), 'approve', null)).toBeNull();
    expect(profileProposalDecisionRefusal('owner', proposal(), 'decline', 'Too broad')).toBeNull();
    expect(profileProposalDecisionRefusal('member', proposal(), 'approve', null)).toBe('Only an Owner or Admin decides profile proposals');
    expect(profileProposalDecisionRefusal('admin', proposal(), 'decline', ' ')).toBe('A decline gives a reason');
    const decided = proposal({ status: 'declined', decidedBy: 'admin', decidedAt: 2, reason: 'No' });
    expect(profileProposalDecisionRefusal('admin', decided, 'approve', null)).toBe('This proposal was already declined');
  });

  test('a proposal is stale once the profile moved past its base; a new profile names no base', () => {
    expect(profileProposalStale(proposal(), 1)).toBe(false);
    expect(profileProposalStale(proposal(), 2)).toBe(true);
    expect(ProfileProposalInputSchema.safeParse({ ...content, profileId: null, base: 1, name: 'Web', summary: '', image: null, note: '' }).success).toBe(false);
    expect(ProfileProposalInputSchema.safeParse({ ...content, profileId: null, base: null, name: 'Web', summary: '', image: null, note: '' }).success).toBe(true);
  });
});
