// Managing a workspace's handle for others (TEAMS-DESIGN §6, Q-H3) in the workspace header's handle menu: Take over
// (role action `workspace.takeover`), Assign a project member alongside the holders and Release another holder (both
// `workspace.assign`). Each item shows only to a role that may; the server checks again and whoever loses or is given
// the handle is told. The holders come on the status row after each change.
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, MenuItem } from '@gitspace/ui';
import { DEFAULT_PROJECT_ROLES, isProjectAction, whyHandle, type ProjectRole } from '@gitspace/protocol/teams';
import type { WorkspaceHandle } from '@gitspace/protocol/rpc-contract';
import { useEffect, useState, type ReactNode } from 'react';
import { Refusal } from './AppSidebar.js';
import { useHandle } from './handle.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';

/** A project member as the Assign dialog lists them: their role there, and why they may not hold it, if so. */
interface Candidate { principalId: string; name: string; role: string; refusal: string | null }

/** The handle menu's Take over, Assign and Release items (`items`, from menu index `from`), and the Assign dialog
 * (`dialog`, rendered beside the menu so it outlives it). `role` undefined: the directory sends none; the items show and
 * the server alone decides. */
export function useHandleManage({ projectId, projectName, workspaceId, workspaceName, holders, role, from }: {
  projectId: string; projectName: string; workspaceId: string; workspaceName: string; holders: readonly string[]; role: ProjectRole | undefined; from: number;
}): { items: ReactNode; dialog: ReactNode } {
  const handle = useHandle();
  const toast = useStackToast();
  const [assigning, setAssigning] = useState(false);
  const [candidates, setCandidates] = useState<readonly Candidate[] | null>(null);
  const [pending, setPending] = useState(false);
  const actorRole = role ?? DEFAULT_PROJECT_ROLES.lead;
  const nameOf = (principalId: string): string => handle?.nameOf(principalId) ?? 'Someone';
  const named = holders.map((principalId) => ({ principalId, name: nameOf(principalId) }));

  // The project's members and roles, read each time the dialog opens.
  useEffect(() => {
    if (!assigning) return;
    let current = true;
    setCandidates(null);
    void Promise.all([rpcClient.projects.members.list({ projectId }), rpcClient.projectRoles.list({})]).then(([members, roles]) => {
      if (!current) return;
      if (members.status === 'error' || roles.status === 'error') { toast.refused(members.status === 'error' ? members.error : roles.status === 'error' ? roles.error : null, 'Read the project’s members'); setAssigning(false); return; }
      const byId = new Map(roles.value.map((view): [string, ProjectRole] => [view.roleId, { id: view.roleId, name: view.name, description: view.description, fixed: view.fixed, custom: view.custom, allowed: new Set(view.allowed.filter(isProjectAction)) }]));
      setCandidates(members.value.filter((member) => !holders.includes(member.principalId)).map((member) => {
        const name = member.displayName ?? nameOf(member.principalId);
        const target = { principalId: member.principalId, name, role: byId.get(member.roleId) ?? null };
        return { principalId: member.principalId, name, role: member.role, refusal: whyHandle({ change: 'assign', actor: { principalId: handle?.principalId ?? '', role: actorRole }, project: projectName, workspace: workspaceName, holders: named, target }) };
      }));
    }, (failure: unknown) => { if (current) { toast.refused(failure, 'Read the project’s members'); setAssigning(false); } });
    return () => { current = false; };
  }, [assigning, projectId]);

  if (!handle) return { items: null, dialog: null };
  const mine = holders.includes(handle.principalId);
  /** Runs one change; on success says `said` and closes the dialog. */
  const run = (call: Promise<{ status: 'ok'; value: WorkspaceHandle } | { status: 'error'; error: Error }>, operation: string, said: string): void => {
    setPending(true);
    void call.then((answer) => {
      if (answer.status === 'error') { toast.refused(answer.error, operation); return; }
      toast.applied(said, null);
      setAssigning(false);
    }, (failure: unknown) => toast.refused(failure, operation)).finally(() => setPending(false));
  };
  const listedHolders = named.map((holder) => holder.name).join(', ');
  const takeOver = !mine && holders.length > 0 && actorRole.allowed.has('workspace.takeover');
  const assign = actorRole.allowed.has('workspace.assign');
  const others = assign ? named.filter((holder) => holder.principalId !== handle.principalId) : [];

  const items = !takeOver && !assign ? null : <>
    {takeOver ? <MenuItem index={from} label="Take over" disabled={pending}
      onSelect={() => run(rpcClient.workspace.handle.takeOver({ workspaceId }), 'Take over', `You took over ${workspaceName} from ${listedHolders} · they’re told`)} /> : null}
    {assign ? <MenuItem index={from + 1} label="Assign…" disabled={pending} onSelect={() => setAssigning(true)} /> : null}
    {others.map((holder, position) => <MenuItem key={holder.principalId} index={from + 2 + position} label={`Release ${holder.name}`} disabled={pending}
      onSelect={() => run(rpcClient.workspace.handle.release({ workspaceId, principalId: holder.principalId }), `Release ${holder.name}`, `${holder.name} no longer holds ${workspaceName} · they’re told`)} />)}
  </>;

  const dialog = <Dialog open={assigning} onOpenChange={(open) => { if (!open) setAssigning(false); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Assign {workspaceName}</DialogTitle>
        <DialogDescription>Add a holder{listedHolders ? ` alongside ${listedHolders}` : ''}. They’re told.</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-2">
        {candidates === null ? <p className="text-caption text-muted-foreground">Reading the project’s members…</p>
          : candidates.length === 0 ? <p className="text-caption text-muted-foreground">Everyone in {projectName} holds it already.</p>
          : candidates.map((candidate) => <div key={candidate.principalId} data-candidate={candidate.principalId} className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <span className="min-w-0 truncate text-body text-foreground">{candidate.name} <span className="text-caption text-muted-foreground">· {candidate.role}</span></span>
              <Button variant="secondary" size="compact" aria-label={`Assign ${candidate.name}`} disabled={pending || candidate.refusal !== null}
                onClick={() => run(rpcClient.workspace.handle.assign({ workspaceId, principalId: candidate.principalId }), `Assign ${candidate.name}`, `${candidate.name} now holds ${workspaceName} · assigned by you; they’re told`)}>Assign</Button>
            </div>
            {candidate.refusal ? <Refusal why={candidate.refusal} /> : null}
          </div>)}
      </div>
    </DialogContent>
  </Dialog>;
  return { items, dialog };
}
