// The workspaces a machine runs, as the account directory places them: the Machines page and Settings › Machines.
import type { SpacePlacementView } from '@gitspace/protocol';
import type { AccountDirectorySnapshot } from '@gitspace/protocol/account-directory';

export type MachineOutOfStep = NonNullable<AccountDirectorySnapshot['workspaces'][number]['outOfStep']>[number];
/** A workspace a machine runs; `workspaceId` null for the project itself; `outOfStep` when its copy there fails to sync. */
export type MachineRun = { projectId: string; workspaceId: string | null; name: string; outOfStep: MachineOutOfStep | null };
/** The part of the directory that says what runs where. */
export interface PlacedWorkspaces {
  placements: readonly SpacePlacementView[];
  workspaces: readonly { id: string; projectId: string; name: string; lifecycle?: string; archivedAt?: string | null; attachedMachineIds?: readonly string[]; outOfStep?: readonly MachineOutOfStep[] }[];
  projects: readonly { id: string; name: string }[];
}

/** What `machineId` runs: the spaces placed on it, then the cloud workspaces it is attached to, each once. */
export function machineRuns(machineId: string, { placements, workspaces, projects }: PlacedWorkspaces): MachineRun[] {
  const items: MachineRun[] = [];
  const seen = new Set<string>();
  const add = (projectId: string, workspaceId: string | null, name: string) => {
    const key = `${projectId}/${workspaceId ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ projectId, workspaceId, name, outOfStep: workspaces.find((workspace) => workspace.projectId === projectId && workspace.id === (workspaceId ?? projectId))?.outOfStep?.find((item) => item.machineId === machineId) ?? null });
  };
  for (const placement of placements) {
    if (placement.holderId !== machineId) continue;
    const workspaceId = placement.spaceId === placement.projectId ? null : placement.spaceId;
    const name = workspaces.find((workspace) => workspace.projectId === placement.projectId && workspace.id === placement.spaceId)?.name
      ?? projects.find((project) => project.id === placement.projectId)?.name ?? placement.spaceId;
    add(placement.projectId, workspaceId, name);
  }
  for (const workspace of workspaces) {
    if (workspace.archivedAt || workspace.lifecycle === 'archived' || !(workspace.attachedMachineIds ?? []).includes(machineId)) continue;
    add(workspace.projectId, workspace.id === workspace.projectId ? null : workspace.id, workspace.name);
  }
  return items;
}
