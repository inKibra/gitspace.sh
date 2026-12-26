// Which dialog of People & roles is open, and drawing it.
import type { JoinOrganization, LeftBehind } from '@gitspace/protocol/people-contract';
import type { PersonConnections, PersonView, ProjectRoleView, TeamInvite } from '@gitspace/protocol/rpc-contract';
import { whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import type { ReactNode } from 'react';
import { AddMemberDialog, CancelInviteDialog, CreateBotDialog, DomainsDialog, InviteDialog, LostDeviceDialog, NewLinkDialog, OffProjectDialog, RemovePersonDialog, SignInLinkDialog, TeamRoleDialog } from './people-flows.js';
import { JoinDialog, JoinFixDialog, JoinOffDialog } from './people-join.js';
import { DeleteStoredDialog, KeepAutomationDialog, LeftMachineGiveDialog, LeftMachineRemoveDialog, LeftWorkspacesDialog, PickLeadDialog, type PausedAutomation } from './people-left.js';
import { DeleteRoleDialog, RoleDialog } from './people-roles.js';
import type { PeopleScene } from './people-scene.js';
import { RevokeCredentialDialog, type RevokeTarget } from './team-flows.js';

export type PeopleFlow =
  | { kind: 'invite'; email: string } | { kind: 'new-link' | 'cancel-invite'; invite: TeamInvite } | { kind: 'domains' }
  | { kind: 'add-member'; projectId: string | null }
  /** `roleId` null takes them out. */
  | { kind: 'off-project'; person: PersonView; projectId: string; roleId: string | null }
  | { kind: 'team-role'; person: PersonView; to: AccountRole } | { kind: 'remove' | 'sign-in-link'; person: PersonView }
  | { kind: 'revoke'; person: PersonView; target: RevokeTarget; last: boolean } | { kind: 'lost'; person: PersonView; connections: PersonConnections }
  /** `name`: what it opens with. */
  | { kind: 'create-bot'; name: string }
  /** `role` null makes one. */
  | { kind: 'role'; role: ProjectRoleView | null } | { kind: 'delete-role'; role: ProjectRoleView }
  | { kind: 'join' | 'join-off' | 'join-fix'; organization: JoinOrganization }
  | { kind: 'keep-automation'; paused: PausedAutomation }
  | { kind: 'left-machine-remove'; machine: LeftBehind['machines'][number] } | { kind: 'left-machine-give'; machine: LeftBehind['machines'][number]; name: string }
  | { kind: 'left-workspaces' | 'delete-stored'; left: LeftBehind }
  | { kind: 'pick-lead'; principalId: string; project: LeftBehind['withoutLead'][number] };

/** `flow`: the open dialog. `onFlow` opens another in its place. */
export function PeopleDialog({ scene, flow, onFlow, onClose }: { scene: PeopleScene; flow: PeopleFlow; onFlow(flow: PeopleFlow): void; onClose(): void }): ReactNode {
  const shared = { scene, onClose };
  switch (flow.kind) {
    case 'invite': return <InviteDialog {...shared} email={flow.email} />;
    case 'new-link': return <NewLinkDialog {...shared} invite={flow.invite} />;
    case 'cancel-invite': return <CancelInviteDialog {...shared} invite={flow.invite} />;
    case 'domains': return <DomainsDialog {...shared} />;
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
    case 'keep-automation': return <KeepAutomationDialog {...shared} paused={flow.paused} />;
    case 'left-machine-remove': return <LeftMachineRemoveDialog {...shared} machine={flow.machine} />;
    case 'left-machine-give': return <LeftMachineGiveDialog {...shared} machine={flow.machine} name={flow.name} />;
    // Some of it may have been given since the dialog opened.
    case 'left-workspaces': return <LeftWorkspacesDialog {...shared} left={scene.data.left.find(({ principalId }) => principalId === flow.left.principalId) ?? flow.left} />;
    case 'delete-stored': return <DeleteStoredDialog {...shared} left={flow.left} />;
    case 'pick-lead': return <PickLeadDialog {...shared} principalId={flow.principalId} project={flow.project} />;
  }
}
