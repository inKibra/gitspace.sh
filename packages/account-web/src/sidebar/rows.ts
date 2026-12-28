import { runsText, type RestackItem, type WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import { sidebarWorkspaceSummary, type SidebarProject, type SidebarSpaceSummary, type SidebarWorkspace } from '../AppSidebar.js';
import { workspaceStatusColor, type WorkspaceView } from '../GitSpaceShell.js';
import type { ProjectGraph } from './project-graph.js';
import type { HandleApi } from '../handle.js';
import type { ChainWorkspace } from './StackChain.js';

/** A row's state: its status colour read as what it asks of you. A workspace with
 * nothing to show (archived, released, never reported) waits. */
export type RowState = 'needs-you' | 'failed' | 'running' | 'waiting';
const STATE_OF: Record<WorkspaceStatusColor, RowState> = { orange: 'needs-you', red: 'failed', green: 'running', blue: 'waiting', dim: 'waiting' };

/** An open workspace as its row, the board's card, the stack chain and the phase rule read it: its relations, as the
 * account directory holds them (`known` once listed there), and its branch's position against its parent and whether it
 * is ahead of that parent, as the project view last published them. `handleHolders`: who holds its handle (none: free);
 * `mine`: the viewer is one of them. `pinned`: it stands beside the project agent, outside the phases. `waitingOn`: whom an agent's wait is addressed to when not to the viewer, as the
 * Inbox addresses it (carried Q7, Q-H13): its holders, or none for a free workspace the viewer's role may not assign
 * ("Waiting on a Lead"); null when it is the viewer's. Such a row waits rather than needs the viewer. */
export interface RowItem extends ChainWorkspace { workspace: SidebarWorkspace; summary: SidebarSpaceSummary | undefined; state: RowState; phase: WorkspaceView['phase'] | null; relatedTo: readonly string[]; aheadOfParent: string | null; known: boolean; handleHolders: readonly string[]; mine: boolean; starred: boolean; pinned: boolean; waitingOn: readonly string[] | null }

/** `viewer`: the person looking, null before it is known (then nothing is theirs and every row is addressed to them). */
export function rowItem(workspace: SidebarWorkspace, graph: ProjectGraph | undefined, viewer: HandleApi | null, starredIds?: ReadonlySet<string>): RowItem {
  const summary = sidebarWorkspaceSummary(workspace);
  const relations = graph?.relations[workspace.id];
  const handleHolders = summary?.handleHolders ?? [];
  const mine = viewer !== null && handleHolders.includes(viewer.principalId);
  const state = STATE_OF[summary ? workspaceStatusColor(summary) : 'dim'];
  // A bot holder's sponsor is addressed in its place, as the Inbox addresses them.
  const addressed = viewer === null || mine || (handleHolders.length === 0 && viewer.mayAssign(workspace.projectId))
    || (handleHolders.every((holder) => viewer.sponsors.has(holder)) && handleHolders.some((holder) => viewer.sponsors.get(holder) === viewer.principalId));
  const waitingOn = state === 'needs-you' && !addressed ? handleHolders : null;
  return {
    id: workspace.id, name: workspace.name, branch: workspace.branch, dependsOn: relations?.dependsOn ?? [], relatedTo: relations?.relatedTo ?? [], stackedOn: relations?.stackedOn ?? null,
    position: relations?.position ?? null, aheadOfParent: relations?.aheadOfParent ?? null, known: relations !== undefined,
    status: summary, workspace, summary, state: waitingOn ? 'waiting' : state, phase: workspace.definition?.phase ?? workspace.phase ?? null,
    handleHolders, mine, starred: starredIds?.has(workspace.id) ?? false, pinned: workspace.definition?.pinned ?? false, waitingOn,
  };
}

/** A row's and a card's line about the agent: what it left running, else its last words; null for an archived one. */
export function agentLine(summary: SidebarSpaceSummary | undefined): string | null {
  if (!summary || summary.closedAt) return null;
  return summary.status?.runs ? runsText(summary.status.runs) : summary.preview ?? null;
}

export function relationsOf(item: RowItem): WorkspaceView['relations'] {
  return { dependsOn: item.dependsOn, relatedTo: item.relatedTo, stackedOn: item.stackedOn };
}

const FOLDED_KEY = 'gitspace.sidebar.collapsedGroups';

/** The phases this browser folded away; missing, malformed or unreadable storage folds none. */
export function readFoldedPhases(): ReadonlySet<string> {
  if (typeof window === 'undefined') return new Set();
  let parsed: unknown = null;
  try { parsed = JSON.parse(window.localStorage.getItem(FOLDED_KEY) ?? 'null'); } catch { /* private mode or malformed */ }
  const phases: unknown = parsed !== null && typeof parsed === 'object' ? Reflect.get(parsed, 'phase') : null;
  return new Set(Array.isArray(phases) ? phases.filter((key: unknown): key is string => typeof key === 'string') : []);
}

/** Kept as earlier releases read it, so a browser that goes back a release keeps working. */
export function storeFoldedPhases(phases: ReadonlySet<string>): void {
  try { window.localStorage.setItem(FOLDED_KEY, JSON.stringify({ state: [], phase: [...phases] })); } catch { /* private mode */ }
}

const COLLAPSED_STACKS_KEY = 'gitspace.sidebar.collapsedStacks';
/** On the Board a stack is a pile until it is unfolded. */
const OPEN_STACKS_KEY = 'gitspace.board.openStacks';

/** The stacks this browser collapsed in the list, and unfolded on the Board, as `<projectId>/<headId>`; missing, malformed
 * or unreadable storage names none. */
export function readStacks(): { collapsed: ReadonlySet<string>; open: ReadonlySet<string> } {
  const read = (key: string): ReadonlySet<string> => {
    if (typeof window === 'undefined') return new Set();
    let parsed: unknown = null;
    try { parsed = JSON.parse(window.localStorage.getItem(key) ?? 'null'); } catch { /* private mode or malformed */ }
    return new Set(Array.isArray(parsed) ? parsed.filter((entry: unknown): entry is string => typeof entry === 'string') : []);
  };
  return { collapsed: read(COLLAPSED_STACKS_KEY), open: read(OPEN_STACKS_KEY) };
}

export function storeStacks({ collapsed, open }: ReturnType<typeof readStacks>): void {
  try {
    window.localStorage.setItem(COLLAPSED_STACKS_KEY, JSON.stringify([...collapsed]));
    window.localStorage.setItem(OPEN_STACKS_KEY, JSON.stringify([...open]));
  } catch { /* private mode */ }
}

/** Every workspace of a project as a stack change reads it, archived ones included (closed), so the list computes the
 * same moves as the server. */
export function restackItems(project: Pick<SidebarProject, 'workspaces' | 'graph'>): RestackItem[] {
  return project.workspaces.map((workspace) => ({
    id: workspace.id, name: workspace.name, phase: workspace.definition?.phase ?? workspace.phase ?? null,
    stackedOn: project.graph?.relations[workspace.id]?.stackedOn ?? null, open: !workspace.closedAt,
  }));
}
