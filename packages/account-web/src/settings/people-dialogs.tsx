// Which dialog of People & roles is open, and drawing it.
import type { ChangedRepository, JoinOrganization, JoinState, KeptOut, LeftBehind, WaitingRepositoryChange } from '@gitspace/protocol/people-contract';
import type { PersonConnections, PersonView, ProjectRoleView, TeamInvite } from '@gitspace/protocol/rpc-contract';
import { whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { Button } from '@gitspace/ui';
import type { ReactNode } from 'react';
import { rpcClient } from '../rpc-client.js';
import { DisconnectAppsDialog } from './disconnect-apps.js';
import { AddMemberDialog, CancelInviteDialog, CreateBotDialog, DomainsDialog, InviteDialog, LostDeviceDialog, NewLinkDialog, OffProjectDialog, RemovePersonDialog, SignInLinkDialog, TeamRoleDialog } from './people-flows.js';
import { InstallAgain, JoinDialog, JoinFixDialog, JoinOffDialog, LetBackDialog, LetInDialog, SettleKeptOutDialog } from './people-join.js';
import { DeleteStoredDialog, KeepAutomationDialog, LeftMachineGiveDialog, LeftMachineRemoveDialog, LeftWorkspacesDialog, PickLeadDialog, type PausedAutomation } from './people-left.js';
import { giveBot } from './people-panel.js';
import { SettleRepositoryDialog } from './people-repositories.js';
import { DecideRepositoryDialog } from './people-repository-changes.js';
import { DeleteRoleDialog, RoleDialog } from './people-roles.js';
import type { PeopleScene } from './people-scene.js';
import { personName, RevokeCredentialDialog, type RevokeTarget } from './team-flows.js';
import { ActionDialog, FlowDialog } from './team-kit.js';

export type PeopleFlow =
  | { kind: 'invite'; email: string } | { kind: 'new-link' | 'cancel-invite'; invite: TeamInvite } | { kind: 'domains' | 'disconnect-apps' }
  | { kind: 'add-member'; projectId: string | null }
  /** `roleId` null takes them out. */
  | { kind: 'off-project'; person: PersonView; projectId: string; roleId: string | null }
  | { kind: 'team-role'; person: PersonView; to: AccountRole } | { kind: 'remove' | 'sign-in-link'; person: PersonView }
  | { kind: 'revoke'; person: PersonView; target: RevokeTarget; last: boolean } | { kind: 'lost'; person: PersonView; connections: PersonConnections }
  /** `name`: what it opens with. */
  | { kind: 'create-bot'; name: string }
  /** `role` null makes one. */
  | { kind: 'role'; role: ProjectRoleView | null } | { kind: 'delete-role'; role: ProjectRoleView }
  | { kind: 'join' | 'join-off' | 'join-fix'; organization: JoinOrganization } | { kind: 'let-back' | 'settle-kept-out'; kept: KeptOut } | { kind: 'let-in'; asked: JoinState['waiting'][number] }
  | { kind: 'settle-repository'; changed: ChangedRepository } | { kind: 'decide-repository'; change: WaitingRepositoryChange }
  | { kind: 'keep-automation'; paused: PausedAutomation }
  | { kind: 'left-machine-remove'; machine: LeftBehind['machines'][number] } | { kind: 'left-machine-give'; machine: LeftBehind['machines'][number]; name: string }
  | { kind: 'left-workspaces' | 'delete-stored'; left: LeftBehind }
  | { kind: 'pick-lead'; principalId: string; project: LeftBehind['withoutLead'][number] }
  | { kind: 'turn-off'; paused: PausedAutomation } | { kind: 'keep-people' | 'install-again'; organization: JoinOrganization } | { kind: 'take-over'; bot: PersonView };

/** `flow`: the open dialog. `onFlow` opens another in its place. */
export function PeopleDialog({ scene, flow, onFlow, onClose }: { scene: PeopleScene; flow: PeopleFlow; onFlow(flow: PeopleFlow): void; onClose(): void }): ReactNode {
  const shared = { scene, onClose };
  switch (flow.kind) {
    case 'invite': return <InviteDialog {...shared} email={flow.email} />;
    case 'new-link': return <NewLinkDialog {...shared} invite={flow.invite} />;
    case 'cancel-invite': return <CancelInviteDialog {...shared} invite={flow.invite} />;
    case 'domains': return <DomainsDialog {...shared} />;
    case 'disconnect-apps': return <DisconnectAppsDialog everyone line={scene} onChanged={scene.reload} onClose={onClose} />;
    case 'add-member': return <AddMemberDialog {...shared} projectId={flow.projectId} />;
    case 'off-project': return <OffProjectDialog {...shared} person={flow.person} projectId={flow.projectId} roleId={flow.roleId} />;
    case 'team-role': return <TeamRoleDialog {...shared} person={flow.person} to={flow.to} />;
    case 'remove': return <RemovePersonDialog {...shared} person={flow.person} />;
    case 'sign-in-link': return <SignInLinkDialog {...shared} person={flow.person} />;
    case 'revoke': {
      const { person, target, last } = flow;
      return <RevokeCredentialDialog person={person} target={target} last={last} own={person.principalId === scene.viewer.principalId} makesLinks={whyAccount(scene.viewer.accountRole, 'account.owners') === null}
        onClose={onClose} onRefused={scene.failed} onChanged={(makeLink) => {
          scene.said(`${target.label} is ${target.kind === 'plugin' ? 'signed out' : 'revoked'}.`);
          scene.reload();
          if (makeLink) onFlow({ kind: 'sign-in-link', person });
        }} />;
    }
    case 'lost': return <LostDeviceDialog {...shared} person={flow.person} connections={flow.connections} onLink={() => onFlow({ kind: 'sign-in-link', person: flow.person })} />;
    case 'create-bot': return <CreateBotDialog {...shared} name={flow.name} />;
    case 'role': return <RoleDialog {...shared} role={flow.role} onFlow={onFlow} />;
    case 'delete-role': return <DeleteRoleDialog {...shared} role={flow.role} />;
    case 'join': return <JoinDialog {...shared} organization={flow.organization} onFlow={onFlow} />;
    case 'join-off': return <JoinOffDialog {...shared} organization={flow.organization} />;
    case 'join-fix': return <JoinFixDialog {...shared} organization={flow.organization} />;
    case 'let-back': return <LetBackDialog {...shared} kept={flow.kept} />;
    case 'settle-kept-out': return <SettleKeptOutDialog {...shared} kept={flow.kept} />;
    case 'let-in': return <LetInDialog {...shared} asked={flow.asked} />;
    case 'settle-repository': return <SettleRepositoryDialog {...shared} changed={flow.changed} />;
    case 'decide-repository': return <DecideRepositoryDialog {...shared} change={flow.change} />;
    case 'keep-automation': return <KeepAutomationDialog {...shared} paused={flow.paused} />;
    case 'left-machine-remove': return <LeftMachineRemoveDialog {...shared} machine={flow.machine} />;
    case 'left-machine-give': return <LeftMachineGiveDialog {...shared} machine={flow.machine} name={flow.name} />;
    // Some of it may have been given since the dialog opened.
    case 'left-workspaces': return <LeftWorkspacesDialog {...shared} left={scene.data.left.find(({ principalId }) => principalId === flow.left.principalId) ?? flow.left} />;
    case 'delete-stored': return <DeleteStoredDialog {...shared} left={flow.left} />;
    case 'pick-lead': return <PickLeadDialog {...shared} principalId={flow.principalId} project={flow.project} />;
    case 'turn-off': {
      const { projectId, automationId, revision, name } = flow.paused;
      return <ActionDialog id="turn-off-automation" title={`Turn off ${name}?`} label="Turn it off" onClose={onClose}
        act={() => scene.run(automationId, `Turn off ${name}`, () => rpcClient.automations.settlePaused({ projectId, automationId, revision, keep: false }), () => { onClose(); return { text: `${name} is off.` }; })}>
        <p className="text-body text-foreground">It stays off until somebody turns it on again, in their own name.</p>
      </ActionDialog>;
    }
    case 'keep-people': {
      const { organizationId, login } = flow.organization;
      return <ActionDialog id="keep-people" title={`Leave @${login} as it is?`} label="Leave it" onClose={onClose}
        act={() => scene.run(`keep:${organizationId}`, 'Leave it', () => rpcClient.team.join.keepPeople({ organizationId }), () => { onClose(); return { text: `People from @${login} stay, until somebody removes them.` }; })}>
        <p className="text-body text-foreground">GitSpace won’t see who leaves the organization, so nobody comes off the team by themselves. Remove them here when they go.</p>
      </ActionDialog>;
    }
    case 'install-again': {
      const { login } = flow.organization;
      return <FlowDialog id="install-again" title={`Install the GitHub App on @${login} again?`} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><InstallAgain scene={scene} login={login} /></>}>
        <p className="text-body text-foreground">GitHub asks you where to install it. Once it is back, GitSpace sees who leaves @{login}.</p>
      </FlowDialog>;
    }
    case 'take-over': return <ActionDialog id="take-over-bot" title={`Take over ${personName(flow.bot)}?`} label="Take it over" onClose={onClose}
      act={async () => { const refusal = await giveBot(scene, flow.bot, scene.viewer.principalId); if (refusal === null) onClose(); return refusal; }}>
      <p className="text-body text-foreground">You answer for it from now on, and it can work again.</p>
    </ActionDialog>;
  }
}
