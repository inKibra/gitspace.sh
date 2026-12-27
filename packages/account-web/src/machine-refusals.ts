// Why the viewer may not attach or detach a machine in a workspace, start or stop its services, settle its conflicts,
// run its checks and setup, prompt its agent or open a terminal (TEAMS-DESIGN §6, §7), for controls that say so before
// they are used. The server decides; what the browser does not know (no directory yet, a machine its person does not
// see) refuses nothing here.
import type { AccountDirectorySnapshot } from '@gitspace/protocol/account-directory';
import { DEFAULT_PROJECT_ROLES, driveRefusal, machinesRefusal, ownComputerText, whyAccount, whyHandle, type AccountRole, type ProjectRole } from '@gitspace/protocol/teams';
import { createContext, useContext, useSyncExternalStore } from 'react';
import { workspaceStatuses } from './workspace-statuses.js';

export interface MachineRefusals {
  /** Detaching a machine of the team's, or settling a conflict. */
  change: string | null;
  /** Attaching this machine, or starting its services. */
  start(machineId: string): string | null;
  /** Detaching this machine, or stopping its services: its own owner always may. */
  letGo(machineId: string): string | null;
  /** Prompting the agent, and running checks and setup. */
  drive: string | null;
  /** Nobody holds the workspace, and the viewer's role may claim it. */
  free: boolean;
  /** Opening a terminal on this machine: on any but the viewer's own, for Owners and Admins. */
  terminal(machineId: string): string | null;
}
const ALLOWED: MachineRefusals = { change: null, start: () => null, letGo: () => null, drive: null, free: false, terminal: () => null };

/** The viewer's role in a project as the directory sends it; undefined from a worker before roles on the directory, and
 * the server alone decides. */
export function viewerProjectRole(project: AccountDirectorySnapshot['projects'][number] | undefined): ProjectRole | undefined {
  const sent = project?.viewerRole;
  return sent ? { id: sent.id, name: sent.name, description: '', fixed: false, custom: false, allowed: new Set(sent.allowed) } : undefined;
}

/** The refusals in the workspace `holders` hold, from the directory; `nameOf`: how the page names a person. */
export function machineRefusals(directory: Pick<AccountDirectorySnapshot, 'projects' | 'workspaces' | 'machines'>, viewer: { principalId: string; accountRole: AccountRole; nameOf(principalId: string): string }, workspaceId: string, holders: readonly string[]): MachineRefusals {
  const workspace = directory.workspaces.find((candidate) => candidate.id === workspaceId);
  const project = directory.projects.find((candidate) => candidate.id === (workspace?.projectId ?? workspaceId));
  if (!project) return ALLOWED;
  const base = workspaceId === project.id;
  const attempt = {
    actor: { principalId: viewer.principalId, role: viewerProjectRole(project) ?? DEFAULT_PROJECT_ROLES.lead }, project: project.name, workspace: workspace?.name ?? project.name,
    holders: holders.map((principalId) => ({ principalId, name: viewer.nameOf(principalId) })),
  };
  const change = machinesRefusal({ ...attempt, base }), drive = driveRefusal(attempt);
  const machineOf = (machineId: string) => directory.machines.find((machine) => machine.id === machineId);
  return {
    change, drive, free: holders.length === 0 && whyHandle({ ...attempt, change: 'claim' }) === null,
    start: (machineId) => {
      const machine = machineOf(machineId);
      if (change !== null || !machine?.owner || machine.owner === viewer.principalId || holders.includes(machine.owner)) return change;
      return ownComputerText(machine.label, viewer.nameOf(machine.owner));
    },
    letGo: (machineId) => machineOf(machineId)?.owner === viewer.principalId ? null : change,
    terminal: (machineId) => (machineOf(machineId)?.owner === viewer.principalId ? null : whyAccount(viewer.accountRole, 'account.resources')) ?? drive,
  };
}

/** `machineRefusals` for the account's directory and viewer (`HandleProvider`); null while the handle is not enforced, and
 * outside the account. */
export const MachineRefusalsContext = createContext<((workspaceId: string, holders: readonly string[]) => MachineRefusals) | null>(null);

/** The refusals in any workspace, by id, following its holders; none until its status row arrives. */
export function useMachineRefusals(): (workspaceId: string) => MachineRefusals {
  const refusals = useContext(MachineRefusalsContext);
  useSyncExternalStore(workspaceStatuses.subscribe, workspaceStatuses.revision, workspaceStatuses.revision);
  return (workspaceId) => {
    const row = workspaceStatuses.get(workspaceId);
    return refusals === null || row === undefined ? ALLOWED : refusals(workspaceId, row.holders ?? []);
  };
}
