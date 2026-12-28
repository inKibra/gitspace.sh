import type { DeploymentStatusView } from '@gitspace/protocol';
import type { WorkspacePicture, WorkspacePull, WorkspaceWork } from '@gitspace/protocol/account-directory';
import type { CloudProjectOperation, CloudWorkspaceDefinition, RemoteBranchState } from '@gitspace/protocol/project-authority';
import { disbandStack, leaveStack, stackBelow, stackSiblingOrder, type RestackItem, type StackMove, type StackRestack, type WorkspaceGoalSummary } from '@gitspace/protocol-workspace';
import type { IconComponentProps } from '@gitspace/ui';
import {
  DropdownContent,
  DropdownMenu,
  DropdownTrigger,
  MenuItem,
  Sidebar,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuActions,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSubItem,
  SidebarUserFooter,
  ThinkingIndicator,
  Tooltip,
  useSidebar,
  DropdownLabel,
  DropdownSeparator,
  type IconComponent,
} from '@gitspace/ui';
import { Archive, ArrowDown, ArrowUp, BarChart07, Check, ChevronRight, DotsHorizontal, Edit03, FolderClosed, GitBranch01, Globe02, Hourglass03, LayersThree01, Link03, Lock01, LogOut04, Maximize01, Minimize01, Pin01, Plus, RefreshCcw01, Rocket02, SearchMd, Server01, Settings01, Square, Star01, Trash01, Users01, Zap, Activity } from '@untitledui/icons';
import { AnimatePresence, motion } from 'framer-motion';
import { createContext, Fragment, useContext, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { glyph } from './glyph.js';
import { converging, latestLaunchProgress, launchPhaseLabel, machineConvergence, RELEASE_TARGETS, runningLabel, workspaceRelease, type LaunchTrack } from './release.js';
import { PRODUCT_ROUTE_LABELS, type AppView, type ProductRoute, type SettingsPageId } from './routes.js';
import { operationActive } from './OperationProgress.js';
import { PHASE_LABEL, PHASES, STATUS_COLOR, StatusDot, workspaceStatusLabel, WorkspaceStatusDot, type AgentScopeView, type ProjectAgentView, type ProjectLifecycleView, type WorkspaceCreationState, type WorkspaceView } from './GitSpaceShell.js';
import { StripVolume } from './chatter/ChatterVolume.js';
import { CHATTER_PROJECT_STRIP } from '@gitspace/protocol/chatter-contract';
import { blocks, lit, relation, type Lit, type Relation } from './sidebar/graph.js';
import { ACCENT, DOWNSTREAM_TONE, HeadTag, LabelText, PhaseTag, PrChips, StackCaption, StackFold, StackMarker, UPSTREAM_TONE } from './sidebar/parts.js';
import type { ProjectGraph } from './sidebar/project-graph.js';
import { baseResetPosition, stackPosition, type StackPosition } from './sidebar/StackChain.js';
import { headRefusal, phaseRefusal, pickRefusal, type PickKind } from './sidebar/stack-rules.js';
import { StackToasts, useStackToast, type StackToastApi } from './sidebar/stack-toast.js';
import { useNow, usePaneActive } from './pane.js';
import { FilterBar } from './sidebar/FilterBar.js';
import { readFoldedPhases, readStacks, relationsOf, restackItems, rowItem, storeFoldedPhases, storeStacks, type RowItem } from './sidebar/rows.js';
import { HandleChips, useHandle } from './handle.js';
import { useMachineRefusals } from './machine-refusals.js';
import { ProjectPermissionContext } from './project-permission.js';
import { typing } from './board/beside.js';
import { WorkBoard, type Destination, type RowPlace } from './board/WorkBoard.js';
import { onlyMine, StateChip, type StackLine } from './board/WorkCard.js';
import { byWork, landing, readWorkFilter, runsOf, sinceText, shows, storeWorkFilter, workOf, type Standing, type Work, type WorkFilter } from './board/work.js';
import { BoardHeader, BoardRailButton } from './board/BoardView.js';
import { SidebarEdge } from './board/Edge.js';
import { foldBoard, openBoard, readBoardProjects, readPicked, setBoard, storePicked } from './board/location.js';
import { InboxButton, InboxPage, InboxSourcesContext, readOpenLine } from './inbox/index.js';
import { openInboxLine } from './inbox/location.js';
import { WithWaits, type Waits } from './inbox/useWaits.js';
import { usePersonalStars } from './personal-stars.js';
export type PhasePermissionRefusal = (projectId: string, projectName: string, phase: WorkspaceView['phase']) => string | null;
export const PhasePermissionContext = createContext<PhasePermissionRefusal>(() => null);
import { RECENT_LIMIT_OPTIONS, useRecentSessions, visibleRecentSessions } from './recent-sessions.js';

/** The rail: the pages that exist of the nine (Board, Projects, People, Services, Machines, Browsers, Sessions, Usage,
 * Settings), with Automations and Monitoring until their replacements exist. Settings opens the full-page Settings. */
const NAV: ReadonlyArray<{ view: Exclude<ProductRoute, 'agent' | 'board'>; icon: IconComponent }> = [
  { view: 'projects', icon: glyph(FolderClosed) },
  { view: 'people', icon: glyph(Users01) },
  { view: 'machines', icon: glyph(Server01) },
  { view: 'browsers', icon: glyph(Globe02) },
  { view: 'usage', icon: glyph(BarChart07) },
  { view: 'automations', icon: glyph(Zap) },
  { view: 'monitoring', icon: glyph(Activity) },
  { view: 'settings', icon: glyph(Settings01) },
];


/** Self-development surface for the sidebar: the Source pill, launched-row badges, and launch actions. */
export interface SidebarDeploymentProps {
  status: DeploymentStatusView;
  /** The launch this browser follows (in flight or the last one), or null when none is known. */
  launch: LaunchTrack | null;
  /** Launch actions are offered only inside the GitSpace project itself. */
  isGitSpaceProject: boolean;
  /** Launch every target from the workspace, or from the project's base space by its project id. */
  onLaunch(workspaceId: string): void | Promise<void>;
  /** The GitSpace project's base branch, which Launch reads from its repository. */
  branch: string;
  /** Read the head of the GitSpace project's branch, then launch every target from that commit. */
  onLaunchBranch(): void | Promise<void>;
  /** Every target returns to the default release; absent on a direct install, which has no Back to default. */
  onBackToDefault?(): void | Promise<void>;
}

export interface SidebarSpaceSummary {
  holder: AgentScopeView['holder'];
  closedAt: Date | null;
  generation?: number;
  status?: AgentScopeView['status'];
  detail?: string | null;
  freshness?: 'fresh' | 'stale' | 'unknown';
  refreshing?: boolean;
  /** Set while the cloud definition is still being created or its creation failed; no placement or runtime applies. */
  creation?: WorkspaceCreationState;
  /** The main agent's latest message as one line of plain text (the status row's `preview`); null before one. */
  preview?: string | null;
  /** The workspace's goal as its status row reports it (the board's card leads with it); null or absent before one. */
  goal?: WorkspaceGoalSummary | null;
  /** The title of its Review Guide, and what a person last wrote there (its status row's `guide` and `asked`). */
  guide?: string | null;
  asked?: { by: string; text: string } | null;
  /** What came out and how far it is, its newest picture, and what GitHub says of its open pull requests (the row's). */
  work?: WorkspaceWork | null;
  picture?: WorkspacePicture | null;
  pulls?: readonly WorkspacePull[];
  /** Since when it is in its state (its status row's `since`: its colour or what it waits on last changed); null before. */
  stateSince?: Date | null;
  /** Since when its oldest open item waits; null with nothing open. */
  waitingSince?: Date | null;
  /** Its handle holders' principals, oldest first (its status row's `holders`); none or absent while it is free. */
  handleHolders?: readonly string[];
}

function summaryLabel(summary: SidebarSpaceSummary): string {
  const status = workspaceStatusLabel(summary);
  if (summary.closedAt) return status;
  if (summary.status || summary.holder.kind === 'released') return [status, summary.detail].filter(Boolean).join(' · ');
  return summary.detail ?? status;
}

const ArchiveGlyph = glyph(Archive);
const DeleteGlyph = glyph(Trash01);
const ReopenGlyph = glyph(RefreshCcw01);
const RenameGlyph = glyph(Edit03);
const CloseGlyph = glyph(Square);
const LaunchGlyph = glyph(Rocket02);
const SettingsGlyph = glyph(Settings01);
const ProjectGlyph = glyph(FolderClosed);
const NewWorkspaceGlyph = glyph(Plus);
const AutomationsGlyph = glyph(Zap);
const StackGlyph = glyph(GitBranch01);
const UnstackGlyph = glyph(ArrowUp);
const WaitsGlyph = glyph(Hourglass03);
const RelatedGlyph = glyph(Link03);
const LeaveGlyph = glyph(LogOut04);
const CollapseGlyph = glyph(Minimize01);
const ExpandGlyph = glyph(Maximize01);
const PinGlyph = glyph(Pin01);
const DisbandGlyph = glyph(LayersThree01);

export interface SidebarWorkspace {
  id: string;
  projectId: string;
  name: string;
  branch: string;
  closedAt: Date | null;
  definition?: CloudWorkspaceDefinition;
  summary?: SidebarSpaceSummary;
  /** The phase when no definition carries it, as a runtime pane's own listing reports it. */
  phase?: WorkspaceView['phase'];
}

/** The status a workspace row shows: its directory summary. An archived row is archived whatever it says. Pickers
 * offering the same workspace show this too. */
export function sidebarWorkspaceSummary(workspace: SidebarWorkspace): SidebarSpaceSummary | undefined {
  const supplied = workspace.summary;
  return workspace.closedAt ? { ...supplied, closedAt: workspace.closedAt, holder: supplied?.holder ?? { kind: 'unknown' } } : supplied;
}

export interface SidebarProject {
  id: string;
  name: string;
  lifecycle?: ProjectLifecycleView['lifecycle'];
  /** The base branch on the origin; null until first checked. */
  remote?: RemoteBranchState | null;
  base?: ProjectAgentView;
  baseSummary?: SidebarSpaceSummary;
  workspaces: SidebarWorkspace[];
  error?: string | null;
  /** The project's operations its views show: a dot after its name says some run or failed. */
  operations?: readonly CloudProjectOperation[];
  /** Each workspace's relations and linked pull request; absent until read, when rows show no stacks or markers. */
  graph?: ProjectGraph;
}

/** A running pane contributes runtime controls; the account owns navigation and lifecycle actions. */
export const AccountSidebarContext = createContext<Dispatch<SetStateAction<AppSidebarProps | null>> | null>(null);

/** An archive the sidebar reports. `done` settles when its operation ends, to what it moved in the stacks (rejected
 * when it failed); `undo` restores the workspace and puts back the moves nobody changed since, waiting for the archive
 * first, and settles when that restore ends, to what it put back and what it left. */
/** `stays`: the files that stay on computers because no commit holds them, and where, as the pill says it; null for none. */
export interface SidebarArchive { stays: string | null; done: Promise<StackRestack>; undo(): Promise<StackRestack> }

export interface AppSidebarProps {
  view: ProductRoute;
  onView(view: AppView): void;
  selected: { projectId: string; workspaceId: string | null } | null;
  /** The open pane's status (the header's exact object); the selected row renders it, so the two cannot disagree. */
  selectedSummary?: SidebarSpaceSummary;
  projects: readonly SidebarProject[];
  machines: Array<{ id: string; label: string }>;
  onSelectProject?(projectId: string): void;
  onSelectWorkspace(workspace: SidebarWorkspace): void;
  onReleaseMachines?(spaceId: string): void | Promise<void>;
  releasePendingSpaceId?: string | null;
  /** Archives a workspace. Resolves to the archive to report (null or nothing: there is none, as when the person
   * cancelled); the pill then says what moved in the stacks, with Undo. */
  onArchive?(spaceId: string): void | Promise<SidebarArchive | null | void>;
  /** Renames a workspace: its id and branch stay. */
  onRename?(spaceId: string, name: string): void | Promise<void>;
  onDelete?(spaceId: string): void | Promise<void>;
  onRestore?(spaceId: string): void | Promise<void>;
  onNewWorkspace?(projectId: string): void;
  onOpenProjectSettings?(projectId: string): void;
  /** Opens Automations with this project chosen. */
  onOpenProjectAutomations?(projectId: string): void;
  /** Automation runs that failed today across every project; the Automations item shows it. */
  failedAutomationRuns?: number;
  onNewProject?(): void;
  /** Opens the global Cmd+K search & ask GitSpace palette. */
  onOpenCommandK?(): void;
  /** Opens Settings on `page` (Profile when absent), e.g. `source` from the pill. */
  onOpenSettings?(page?: SettingsPageId): void;
  /** Null or absent when this install has no deployment status (not a GitSpace tenant). */
  deployment?: SidebarDeploymentProps | null;
  /** Writes a workspace's relations over `expected`, what the list last read (the server refuses, by throwing, when they
   * changed since), and resolves to the relations it applied. Absent: the list offers no stack, waits-on or related
   * changes. */
  onSetRelations?(workspaceId: string, relations: WorkspaceView['relations'], expected: WorkspaceView['relations']): Promise<WorkspaceView['relations']>;
  /** Moves any workspace's phase from `expectedPhase`, what the list last read (refused, by throwing, when it changed
   * since; null when unread). Absent: rows offer no phase section. */
  onSetPhase?(projectId: string, workspaceId: string, phase: WorkspaceView['phase'], expectedPhase: WorkspaceView['phase'] | null): Promise<void>;
  /** Hands the head `headId`'s stack to `newHeadId`, one of its members, or disbands it (null), over `expected`: the
   * moves the list computed from what it last read (refused, by throwing, when the stack changed since). Resolves to
   * what it moved. Absent, or without `onUndoStackChange`: heads offer no Leave or Disband. */
  onChangeStack?(projectId: string, headId: string, newHeadId: string | null, expected: readonly StackMove[]): Promise<StackRestack>;
  /** Puts back the moves a stack change made that nobody changed since; resolves to what it put back and what it left. */
  onUndoStackChange?(projectId: string, headId: string, moved: readonly StackMove[]): Promise<StackRestack>;
  /** Pins a workspace beside its project's agent, outside the phases, or puts it back. */
  onSetPinned?(workspaceId: string, pinned: boolean): Promise<void>;
}

/** A row menu's stack and relation action. */
interface StackAction { key: string; label: string; icon: IconComponent; act(): void }
/** A row menu's Phase section: the phase it is in, why each other one is refused (null when it isn't), and the move. */
export interface PhaseSection { current: WorkspaceView['phase'] | null; refusal(phase: WorkspaceView['phase']): string | null; onSet(phase: WorkspaceView['phase']): void }

/** Why a menu item or a picked row is refused, under it. */
export function Refusal({ why }: { why: string }) {
  return <span className="flex items-start gap-1 px-2 pb-1.5 text-[11px] leading-snug text-muted-foreground"><Lock01 width={11} height={11} className="mt-[2px] shrink-0" />{why}</span>;
}

/** The four phases as menu items from `from`; one the phase rule refuses is disabled, with why under it. */
export function PhaseMenuItems({ phase, from }: { phase: PhaseSection; from: number }) {
  return <>{PHASES.map((option, index) => {
    const why = phase.refusal(option);
    return <Fragment key={option}>
      <MenuItem index={from + index} label={PHASE_LABEL[option]} checked={option === phase.current} disabled={why !== null} onSelect={() => { if (option !== phase.current) phase.onSet(option); }} />
      {why ? <Refusal why={why} /> : null}
    </Fragment>;
  })}</>;
}

/** Whether any account target selects this workspace's newest release. */
function launchedFrom(deployment: SidebarDeploymentProps | null | undefined, workspaceId: string): boolean {
  if (!deployment) return false;
  const release = workspaceRelease(deployment.status, workspaceId);
  return release !== null && RELEASE_TARGETS.some((target) => deployment.status.desired[target] === release.sha);
}

function SpaceMenu({ space, projectId, kind, summary, deployment, onReleaseMachines, releasePendingSpaceId, onArchive, onRestore, onDelete, onRename, onInspect, onNewWorkspace, onOpenProjectSettings, onOpenAutomations, starred, onToggleStar, pinned = false, onTogglePin, phase, stack = [], triggerClassName }: { space: Pick<AgentScopeView, 'id' | 'name'>; projectId: string; kind: AgentScopeView['kind']; summary?: SidebarSpaceSummary; onRename?: () => void; onInspect?: () => void; onNewWorkspace?: () => void; onOpenProjectSettings?: () => void; onOpenAutomations?: () => void; starred?: boolean; onToggleStar?: () => void; pinned?: boolean; onTogglePin?: (() => void) | undefined; phase?: PhaseSection; stack?: readonly StackAction[]; triggerClassName?: string } & Pick<AppSidebarProps, 'deployment' | 'onReleaseMachines' | 'releasePendingSpaceId' | 'onArchive' | 'onRestore' | 'onDelete'>) {
  const releaseRefusal = useMachineRefusals()(space.id).change;
  const allows = useContext(ProjectPermissionContext);
  const archived = !!summary?.closedAt;
  const held = !archived && summary?.holder.kind === 'held';
  const launchable = (held || (!archived && summary?.holder.kind === 'cloud')) && deployment?.isGitSpaceProject === true;
  const canRelease = !archived && !summary?.creation && !!onReleaseMachines;
  const canRestore = kind === 'workspace' && archived && !!onRestore && allows(projectId, 'workspace.archive');
  // Pinned work goes on for good: it is unpinned before it is archived.
  const canArchive = kind === 'workspace' && !archived && !pinned && !summary?.creation && !!onArchive && allows(projectId, 'workspace.archive');
  const canDelete = kind === 'workspace' && !!onDelete && allows(projectId, 'workspace.delete');
  const canRename = kind === 'workspace' && !summary?.creation && !!onRename;
  const canStar = kind === 'workspace' && !archived && !!onToggleStar;
  const phased = kind === 'workspace' && !archived && phase !== undefined;
  const stacking = kind === 'workspace' && !archived && stack.length > 0;
  const tail = canRelease || canRestore || canArchive || canDelete || launchable || (kind === 'project' && !!deployment?.isGitSpaceProject);
  if (!onInspect && !onNewWorkspace && !onOpenProjectSettings && !onOpenAutomations && !canStar && !canRelease && !canRestore && !canArchive && !canDelete && !canRename && !onTogglePin && !launchable && !phased && !stacking) return null;
  const launching = deployment?.launch?.status === 'running';
  let index = 0;
  const head = (onInspect ? 1 : 0) + (onNewWorkspace ? 1 : 0) + (onOpenProjectSettings ? 1 : 0) + (onOpenAutomations ? 1 : 0) + (canStar ? 1 : 0) + (onTogglePin ? 1 : 0) + (canRename ? 1 : 0);
  const phases = phased ? PHASES.length : 0;
  let next = head + phases + (stacking ? stack.length : 0);
  const checked = phased && phase.current ? head + PHASES.indexOf(phase.current) : undefined;
  const StarGlyph = glyph(Star01);
  return <DropdownMenu>
    <DropdownTrigger render={<SidebarMenuAction className={triggerClassName} aria-label={`Space actions for ${space.name}`}><DotsHorizontal width={16} height={16} strokeWidth={1.5} /></SidebarMenuAction>} />
    <DropdownContent className="min-w-[240px] w-[240px]" align="start" sideOffset={4} checkedIndex={checked}>
      {onInspect ? <MenuItem index={index++} icon={ProjectGlyph} label="Open project agent" onSelect={onInspect} /> : null}
      {onNewWorkspace ? <MenuItem index={index++} icon={NewWorkspaceGlyph} label="New workspace" onSelect={onNewWorkspace} /> : null}
      {onOpenProjectSettings ? <MenuItem index={index++} icon={SettingsGlyph} label="Project settings" onSelect={onOpenProjectSettings} /> : null}
      {onOpenAutomations ? <MenuItem index={index++} icon={AutomationsGlyph} label="Automations" onSelect={onOpenAutomations} /> : null}
      {canStar ? <MenuItem index={index++} icon={StarGlyph} label={starred ? 'Remove star' : 'Star workspace'} onSelect={() => onToggleStar?.()} /> : null}
      {onTogglePin ? <MenuItem index={index++} icon={PinGlyph} label={pinned ? 'Unpin, back to its phase' : 'Pin below the project agent'} onSelect={onTogglePin} /> : null}
      {canRename ? <MenuItem index={index++} icon={RenameGlyph} label="Rename workspace" onSelect={() => onRename?.()} /> : null}
      {phased ? <>{head ? <DropdownSeparator /> : null}<DropdownLabel>Phase</DropdownLabel><PhaseMenuItems phase={phase} from={head} /></> : null}
      {stacking ? <>{head + phases ? <DropdownSeparator /> : null}{stack.map((action, offset) => <MenuItem key={action.key} index={head + phases + offset} icon={action.icon} label={action.label} onSelect={action.act} />)}</> : null}
      {(phased || stacking) && tail ? <DropdownSeparator /> : null}
      {canRelease ? <MenuItem index={next++} icon={CloseGlyph} label={releasePendingSpaceId === space.id ? 'Releasing machine caches…' : 'Release machine caches'} disabled={releaseRefusal !== null || (releasePendingSpaceId !== null && releasePendingSpaceId !== undefined)} onSelect={() => void onReleaseMachines?.(space.id)} /> : null}
      {canRelease && releaseRefusal !== null ? <Refusal why={releaseRefusal} /> : null}
      {canRestore ? <MenuItem index={next++} icon={ReopenGlyph} label="Restore workspace" onSelect={() => void onRestore?.(space.id)} /> : null}
      {canArchive ? <MenuItem index={next++} icon={ArchiveGlyph} label="Archive workspace" onSelect={() => void onArchive?.(space.id)} /> : null}
      {canDelete ? <MenuItem index={next++} icon={DeleteGlyph} label="Delete workspace" onSelect={() => void onDelete?.(space.id)} /> : null}
      {launchable && deployment ? <MenuItem index={next++} icon={LaunchGlyph} label="Launch GitSpace from here" disabled={launching} onSelect={() => void deployment.onLaunch(space.id)} /> : null}
      {kind === 'project' && deployment?.isGitSpaceProject ? <MenuItem index={next++} icon={LaunchGlyph} label={`Launch ${deployment.branch}`} disabled={launching} onSelect={() => void deployment.onLaunchBranch()} /> : null}
      {launchable && deployment?.onBackToDefault && launchedFrom(deployment, space.id) ? <MenuItem index={next++} icon={ReopenGlyph} label="Back to default" disabled={launching} onSelect={() => void deployment.onBackToDefault?.()} /> : null}
    </DropdownContent>
  </DropdownMenu>;
}

function LaunchedGlyph() {
  return <span className="ml-1 inline-flex shrink-0 items-center text-muted-foreground" title="GitSpace has a selected release from this workspace" aria-label="GitSpace has a selected release from this workspace"><Rocket02 width={12} height={12} strokeWidth={1.5} /></span>;
}

/** The origin has commits this branch's copy lacks; quiet beside the name, apart from the status dot and badges. */
function BehindOriginGlyph({ branch }: { branch: string | null }) {
  return <span className="ml-1 inline-flex shrink-0 items-center text-muted-foreground" role="img" title={branch ? `Behind origin/${branch}` : 'Behind origin'} aria-label="Behind origin"><ArrowDown width={12} height={12} strokeWidth={1.5} /></span>;
}

/** Blue and pulsing while the project's operations run, red once one failed until it is retried or dismissed. */
function ProjectOperationsGlyph({ operations }: { operations: readonly CloudProjectOperation[] }) {
  const failed = operations.filter((operation) => operation.state === 'failed').length;
  const running = operations.filter(operationActive).length;
  if (!failed && !running) return null;
  const summary = `Operations: ${[running ? `${running} running` : null, failed ? `${failed} failed` : null].filter(Boolean).join(', ')}`;
  return <span className="ml-1.5 inline-flex shrink-0 items-center" role="img" title={summary} aria-label={summary}><StatusDot color={failed ? 'red' : 'blue'} pulse={!failed} /></span>;
}

/**
 * Source pill: what this machine runs, or the launch phase while one is in
 * flight. Failures stick until the next launch replaces the track.
 */
function SourcePill({ deployment, onOpenSettings }: { deployment: SidebarDeploymentProps } & Pick<AppSidebarProps, 'onOpenSettings'>) {
  const { status, launch } = deployment;
  const running = launch?.status === 'running';
  const failed = launch?.status === 'failed';
  const progress = running && launch ? latestLaunchProgress(launch) : null;
  let label = runningLabel(status);
  if (progress) label = launchPhaseLabel(progress);
  else if (failed) label = 'Launch failed';
  else if (converging(status)) {
    const machines = machineConvergence(status);
    label = machines.applied < machines.total
      ? `converging ${machines.applied}/${machines.total} machines`
      : 'Applying releases…';
  }
  const tooltip = `Worker ${status.current.worker.version ?? 'unknown'}`;
  return <SidebarMenu>
    <SidebarMenuItem>
      <Tooltip content={tooltip} side="top">
        <SidebarMenuButton size="sm" icon={LaunchGlyph} aria-label={`Source · ${label}`} data-launch={running ? 'running' : failed ? 'failed' : undefined} className={failed ? 'text-destructive [&_span]:text-destructive' : undefined} onClick={() => onOpenSettings?.('source')}>
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate">{label}</span>
            {running ? <ThinkingIndicator size="compact" className="shrink-0 p-0 [&>span[aria-hidden]]:hidden" /> : null}
          </span>
        </SidebarMenuButton>
      </Tooltip>
    </SidebarMenuItem>
  </SidebarMenu>;
}


/** Left inset of a first-level row (its stack's fold stands there), of a row in a stack, and of a shortcut; the x of the
 * line that leads from a head to its stack. */
const INSET = { first: 16, stacked: 32, shortcut: 8 };
const STACK_GUIDE = 8;
const ROW = 'relative flex w-full min-w-0 select-none flex-col gap-0.5 rounded-[10px] py-1.5 pr-2 text-left outline-none transition-[opacity,background-color] duration-150 focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50';

/** What the pill says of stack moves: a workspace stacked on nothing with members after the moves reads "Billing
 * emails is the head now; Billing docs is on it" (its own members count too), one without "… is at the top level now";
 * a member's children "Invoices is on Billing export now". `open` is the project's open workspaces as stacked before. */
function movedParts(moved: readonly StackMove[], open: readonly { id: string; name: string; stackedOn: string | null }[]): string[] {
  const nameOf = (id: string) => open.find((workspace) => workspace.id === id)?.name ?? id;
  const onto = (id: string | null) => moved.filter((move) => move.to === id);
  const said = (moves: readonly StackMove[], rest: string) => `${new Intl.ListFormat('en', { type: 'conjunction' }).format(moves.map((move) => nameOf(move.workspaceId)))} ${moves.length === 1 ? 'is' : 'are'} ${rest}`;
  // A promoted workspace heads a stack when anything open is stacked on it once the moves are made.
  const heads = onto(null).filter((head) => open.some((workspace) => (moved.find((move) => move.workspaceId === workspace.id) ?? { to: workspace.stackedOn }).to === head.workspaceId));
  const top = onto(null).filter((move) => !heads.includes(move));
  const parents = [...new Set(moved.flatMap((move) => move.to !== null && !heads.some((head) => head.workspaceId === move.to) ? [move.to] : []))];
  return [
    ...heads.map((head) => onto(head.workspaceId).length ? `${nameOf(head.workspaceId)} is the head now; ${said(onto(head.workspaceId), 'on it')}` : `${nameOf(head.workspaceId)} is the head now`),
    ...parents.map((parent) => said(onto(parent), `on ${nameOf(parent)} now`)),
    ...top.length ? [said(top, 'at the top level now')] : [],
  ];
}

/** What the pill says once an archive ran: the workspace archived and where the workspaces stacked on it went
 * (`movedParts`), read against `open`, the project's other open workspaces as stacked before the archive. */
function archivedText(name: string, moved: readonly StackMove[], open: readonly { id: string; name: string; stackedOn: string | null }[]): string {
  const parts = movedParts(moved, open);
  return parts.length ? `${name} archived. ${parts.join('. ')}.` : `${name} archived`;
}

/** What the pill says once an archive's Undo ran: the workspace back, and each move it could not put back with why. */
function restoredText(name: string, restack: StackRestack): string {
  if (restack.kept.length) return `${name} restored. Not put back: ${restack.kept.map((kept) => kept.reason).join('; ')}.`;
  return restack.moved.length ? `${name} restored, its stack put back` : `${name} restored`;
}

/** Reports an archive on the pill: that it started, with its Undo, then what it did (`said`, of the moves it made in the
 * stacks) and which files stay on computers. A line that names files stands until it is closed. */
export function reportArchive(toast: StackToastApi, name: string, archive: SidebarArchive, said: (moved: readonly StackMove[]) => string): void {
  const revise = toast.applied(`Archiving ${name}…`, async () => restoredText(name, await archive.undo()), archive.stays !== null);
  void archive.done.then(({ moved }) => {
    const text = said(moved);
    revise(archive.stays === null ? text : `${text}${text.endsWith('.') ? '' : '.'} ${archive.stays}`);
  }, (failure: unknown) => {
    revise(null);
    toast.refused(failure, 'Archive workspace');
  });
}

/** What the pill says once a head left its stack ("Billing export left its stack. Invoices is the head now; Ledger is
 * on it.") or disbanded it ("Billing export's stack is disbanded. Invoices, Ledger and Refunds are at the top level."). */
function stackChangedText(head: string, leaving: boolean, moved: readonly StackMove[], open: readonly { id: string; name: string; stackedOn: string | null }[]): string {
  if (leaving) return `${head} left its stack. ${movedParts(moved, open).join('. ')}.`;
  const names = moved.map((move) => open.find((workspace) => workspace.id === move.workspaceId)?.name ?? move.workspaceId);
  return `${head}'s stack is disbanded. ${new Intl.ListFormat('en', { type: 'conjunction' }).format(names)} ${names.length === 1 ? 'is' : 'are'} at the top level.`;
}

/** What the pill says once a stack change's Undo ran, and each move it could not put back with why. */
function stackPutBackText(head: string, leaving: boolean, restack: StackRestack): string {
  const back = leaving ? `${head} heads its stack again` : `${head}'s stack is back together`;
  return restack.kept.length ? `${back}. Not put back: ${restack.kept.map((kept) => kept.reason).join('; ')}.` : back;
}

/** Where a workspace's menu is opened: on its row, its row among the starred or recent ones, or its card. */
type Section = 'row' | 'starred' | 'recent' | 'card';

/** The list choosing for one workspace: what it stacks on (applied on a pick), its waits-on or related set (`draft`,
 * applied by Done), or, for a head leaving its stack (`head`), who heads it next (applied on a pick). */
type Mode = { kind: PickKind | 'head'; projectId: string; id: string; draft: readonly string[] };
/** A row while choosing: the source, a choice (its ring filled once chosen), or refused, with why. */
type Target = { role: 'source' } | { role: 'choice'; chosen: boolean } | { role: 'refused'; why: string };
/** The list's picker. `hover` is the choice under the pointer (a workspace, or `top` for the bar's Top level while
 * stacking). */
interface Picker {
  mode: Mode | null;
  hover: string | null;
  setHover(id: string | null): void;
  dragging: string | null;
  setDragging(id: string | null): void;
  start(item: RowItem, kind: PickKind | 'head'): void;
  /** A click (or a drop) on a row, or on the bar's Top level (`top`). A stack applies; a waits-on or related toggles the draft. */
  pick(id: string): void;
  leave(): void;
}
/** Writes a workspace's relations, reports the change with Undo or the refusal. */
type EditRelations = (item: RowItem, after: WorkspaceView['relations'], text: string) => void;
/** Moves a workspace's phase, reports the move with Undo or the refusal. */
type MovePhase = (item: RowItem, phase: WorkspaceView['phase']) => void;
/** Hands a head's stack to `newHead`, or disbands it (null); reports the change with Undo or the refusal. */
type ChangeStack = (head: RowItem, newHead: RowItem | null) => void;
/** The name being edited in place: Enter or leaving the field keeps it, Escape keeps the old one. */
function RenameInline({ name, onDone }: { name: string; onDone(name: string | null): void }) {
  const [value, setValue] = useState(name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.select(); }, []);
  return <input ref={input} autoFocus value={value} maxLength={160} aria-label="Workspace name" onChange={(event) => setValue(event.target.value)}
    onKeyDown={(event) => { if (event.key === 'Enter') onDone(value.trim() || null); if (event.key === 'Escape') onDone(null); }} onBlur={() => onDone(value.trim() || null)}
    className="h-6 min-w-0 flex-1 rounded-[6px] border border-[#6B97FF] bg-transparent px-1 text-body outline-none" />;
}

/** A choice's mark at the row's right edge while choosing: a ring to pick, filled once chosen. */
function Ring({ chosen }: { chosen: boolean }) {
  return <span aria-hidden className="absolute right-2 top-1/2 flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-white transition-colors" style={{ border: `1.5px solid ${chosen ? ACCENT : 'color-mix(in oklab, var(--foreground) 28%, transparent)'}`, background: chosen ? ACCENT : 'transparent' }}>
    {chosen ? <Check width={11} height={11} strokeWidth={3} /> : null}
  </span>;
}

/**
 * A workspace as a row of the list: what it is doing, its project (null while one is picked) and since when; its name and
 * what it asks or is about; then, small, what it is about or what goes on, its pull request and where it stands in its stack. A
 * focused workspace lights what it sits on or waits on (violet edge) and what sits on it or waits on it (teal edge).
 * While `renaming`, a field takes the place of its words; double-clicking them starts it. While choosing (`target`), only
 * its last line and right edge change: the source says what the change would make of it, a refused row says why, a choice
 * shows its ring.
 */
function WorkspaceRow({ work, now, project, inset, fold, dimmed, kin, selected, meta, override, flags, title, target, actions, volume, renaming, onStartRename, onHover, onClick, drag, shortcutSection }: {
  work: Work; now: number; project: string | null; inset: number; kin: Relation; /** Only there to keep its stack whole under a filter. */ dimmed: boolean; /** A head's stack fold (`StackFold`), left of its words; outside the row's button, which it would otherwise nest in. */ fold: ReactNode; selected: boolean; meta: ReactNode; override: ReactNode; flags: ReactNode; title: string;
  target: Target | null; actions: ReactNode; renaming?: { onDone(name: string | null): void }; onStartRename?(): void; onHover(id: string | null): void; onClick(): void;
  drag?: { draggable: boolean; start(): void; drop(): void; end(): void };
  shortcutSection?: 'starred' | 'recent';
  /** The Chatter volume indicator; outside the row's button, which it would otherwise nest in. */
  volume?: ReactNode;
}) {
  const { item, state } = work, { summary } = item, archived = !!summary?.closedAt;
  // Chips only where the account gives the handle (not in pickers and previews outside it).
  const handled = useHandle() !== null;
  const tone = kin === 'upstream' ? UPSTREAM_TONE : kin === 'downstream' ? DOWNSTREAM_TONE : null;
  const freshness = summary?.freshness ?? (summary?.status ? 'fresh' : 'unknown');
  const source = target?.role === 'source', quiet = state === 'quiet' && (!target || override === null);
  const under = state === 'needs' && work.title !== work.says ? work.title === item.name ? null : work.title : work.note;
  // Words that begin with the name, as those it was named after do, go on from it.
  const after = work.says.toLowerCase().startsWith(item.name.toLowerCase()) ? work.says.slice(item.name.length) : `: ${work.says}`;
  // The volume indicator stands at the end of the row's last line, which ends before it. Touch leaves room for the menu.
  const beforeVolume = volume && !renaming && !target ? 'pr-5 [@media(hover:none)]:pr-0' : '';
  const className = `${ROW} ${target ? 'pr-8' : 'group-hover/menu-sub-item:pr-8 [@media(hover:none)]:pr-9'} ${target ? target.role === 'refused' ? 'opacity-45' : 'cursor-pointer hover:bg-hover' : `${selected ? 'bg-active' : 'hover:bg-hover'} ${kin === 'unrelated' || dimmed ? 'opacity-40' : ''}`}`;
  const style = { paddingLeft: inset, ...(source ? { background: `color-mix(in oklab, ${ACCENT} 12%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${ACCENT} 45%, transparent)` } : {}) };
  const body = <>
    {inset === INSET.stacked ? <span aria-hidden className="pointer-events-none absolute inset-y-0 w-px bg-border" style={{ left: STACK_GUIDE }} /> : null}
    {tone ? <>
      <span aria-hidden className="pointer-events-none absolute inset-y-0 right-0 rounded-[10px]" style={{ left: Math.max(inset - 6, 0), background: `linear-gradient(90deg, color-mix(in oklab, ${tone} 16%, transparent), transparent 75%)` }} />
      <span aria-hidden className="pointer-events-none absolute inset-y-1 w-0.5 rounded-full" style={{ left: Math.max(inset - 6, 0), background: tone, boxShadow: `0 0 8px color-mix(in oklab, ${tone} 60%, transparent)` }} />
    </> : null}
    <span className="relative flex min-h-[18px] min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground" data-freshness={freshness}>
      {archived ? <ArchiveGlyph size={13} strokeWidth={1.5} /> : <StateChip chip={work.chip} small />}
      {project === null ? null : <span className="min-w-0 truncate">{project}</span>}
      {flags}
      <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">{renaming || target || !handled || archived || onlyMine(item) ? null : <HandleChips holders={item.handleHolders} />}{work.since ? <span className="tabular-nums">{sinceText(work.since, now)}</span> : null}</span>
    </span>
    {renaming ? <RenameInline name={item.name} onDone={renaming.onDone} />
      : <span onDoubleClick={onStartRename && !target ? (event) => { event.preventDefault(); onStartRename(); } : undefined} className={`relative text-[13.5px] leading-[1.33] [overflow-wrap:anywhere] ${quiet || archived ? `line-clamp-1 text-muted-foreground ${beforeVolume}` : `${state === 'needs' ? 'line-clamp-3' : 'line-clamp-2'} text-foreground`}`}><span className={quiet || archived ? 'font-medium' : 'font-semibold'}>{item.name}</span>{after}</span>}
    {override || !quiet && !archived ? <span className={`relative flex min-h-[16px] min-w-0 items-center gap-1.5 overflow-hidden text-[12px] text-muted-foreground ${beforeVolume}`}>
      {override ?? <>{under ? <span data-workspace-preview="" className="min-w-16 flex-1 truncate">{under}</span> : <span className="flex-1" />}{meta}</>}
    </span> : null}
    {target?.role === 'choice' ? <Ring chosen={target.chosen} /> : null}
  </>;
  return <SidebarMenuSubItem data-workspace={shortcutSection ? undefined : item.id} data-workspace-shortcut={shortcutSection ? item.id : undefined} data-shortcut-section={shortcutSection} data-relation={kin} data-card={shortcutSection ? undefined : item.id}>
    {renaming ? <div className={className} style={style}>{body}</div>
      : <button type="button" aria-label={`${work.chip.label}: ${work.says}, ${item.name}`} aria-current={selected && !target ? 'page' : undefined} title={title} aria-description={summary?.detail ?? undefined} data-pick={target?.role}
        draggable={drag?.draggable} onDragStart={drag ? (event) => { event.dataTransfer.setData('text/plain', item.id); drag.start(); } : undefined}
        onDragOver={drag ? (event) => event.preventDefault() : undefined} onDrop={drag ? (event) => { event.preventDefault(); drag.drop(); } : undefined} onDragEnd={drag?.end}
        onMouseEnter={() => onHover(item.id)} onMouseLeave={() => onHover(null)} onFocus={() => onHover(item.id)} onBlur={() => onHover(null)} onClick={onClick}
        className={className} style={style}>{body}</button>}
    {fold}
    {renaming || target ? null : volume}
    {renaming || target ? null : <SidebarMenuActions showOnHover className="top-1 rounded-md bg-gradient-to-l from-background via-background/95 to-transparent pl-4 pr-0.5 [@media(hover:none)]:bg-none">{actions}</SidebarMenuActions>}
  </SidebarMenuSubItem>;
}

/** The source as it would sit after the stack being previewed: faint, at its new level, saying what it would be on. */
function Ghost({ source, parent, carried, stacked }: { source: RowItem; parent: RowItem | undefined; carried: number; stacked: boolean }) {
  return <motion.li initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.14 }} className="relative list-none overflow-hidden" aria-hidden data-landing={source.id}>
    {stacked ? <span className="pointer-events-none absolute inset-y-0 w-px bg-border" style={{ left: STACK_GUIDE }} /> : null}
    <div className="relative my-0.5 flex min-h-[38px] items-center gap-1.5 rounded-[10px] border border-dashed pr-2" style={{ marginLeft: (stacked ? INSET.stacked : INSET.first) - 6, paddingLeft: 5, borderColor: `color-mix(in oklab, ${ACCENT} 60%, transparent)`, background: `color-mix(in oklab, ${ACCENT} 6%, transparent)` }}>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-body" style={{ color: ACCENT }}>{source.name}</span>
        <span className="truncate text-[11px] text-muted-foreground">{parent ? `↳ on ${parent.name}` : 'top level'}{carried ? ` · +${carried} stacked on it` : ''}</span>
      </span>
    </div>
  </motion.li>;
}

/**
 * The header's mode bar while choosing, over the page nav so nothing below moves: what is being chosen for which
 * workspace (its name scrolls its row into view), what the choice would do, Cancel (Esc) and, for waits-on and related,
 * Done (Enter).
 */
function PickerBar({ mode, source, items, restack, hover, onHover, onReveal, onTop, onCancel, onDone }: { mode: Mode; source: RowItem; items: readonly RowItem[]; restack: readonly RestackItem[]; hover: string | null; onHover(id: string | null): void; onReveal(): void; onTop(): void; onCancel(): void; onDone(): void }) {
  const name = <button type="button" onClick={onReveal} className="font-semibold underline decoration-white/40 underline-offset-2 hover:decoration-white">{source.name}</button>;
  const named = (ids: readonly string[]) => ids.map((id) => items.find((item) => item.id === id)?.name ?? id).join(', ');
  let title: ReactNode;
  let detail: string;
  if (mode.kind === 'stack') {
    title = <>Stack {name} on…</>;
    const into = items.find((item) => item.id === hover);
    const carried = stackBelow(items, mode.id).length;
    detail = hover === 'top' ? 'Moves to the top level' : into ? `On ${into.name}${carried ? ` · its ${carried} stacked come too` : ''}` : source.stackedOn === null ? 'Pick a workspace' : 'Pick a workspace, or the top level';
  } else if (mode.kind === 'head') {
    title = <>Who heads {name}'s stack next?</>;
    const into = items.find((item) => item.id === hover);
    const onto = into ? leaveStack(restack, mode.id, into.id).slice(1).map((move) => items.find((item) => item.id === move.workspaceId)?.name ?? move.workspaceId) : [];
    detail = into ? `${into.name} heads the stack${onto.length ? ` · ${new Intl.ListFormat('en', { type: 'conjunction' }).format(onto)} ${onto.length === 1 ? 'moves' : 'move'} onto it` : ''}` : `Pick a member; ${source.name} stays open at the top level`;
  } else {
    title = mode.kind === 'waits' ? <>{name} waits on…</> : <>{name} is related to…</>;
    const was = mode.kind === 'waits' ? source.dependsOn : source.relatedTo;
    const added = mode.draft.filter((id) => !was.includes(id));
    const removed = was.filter((id) => !mode.draft.includes(id));
    detail = added.length || removed.length ? [added.length ? `+ ${named(added)}` : '', removed.length ? `− ${named(removed)}` : ''].filter(Boolean).join('  ') : 'Pick to check or uncheck';
  }
  const enter = { opacity: 0, y: 8 };
  return <motion.div key="mode" role="group" aria-label="Choosing" initial={enter} exit={enter} transition={{ duration: 0.2, ease: 'easeOut' }}
    animate={{ opacity: 1, y: 0, boxShadow: [`0 0 0 0px color-mix(in oklab, ${ACCENT} 70%, transparent)`, `0 0 0 6px color-mix(in oklab, ${ACCENT} 0%, transparent)`] }}
    className="absolute inset-x-0 -inset-y-1.5 z-10 flex items-center gap-2 rounded-[12px] pl-3 pr-1.5 text-white" style={{ background: ACCENT }}>
    <span className="flex min-w-0 flex-1 flex-col leading-tight">
      <span className="truncate text-[12.5px]">{title}</span>
      <span className="truncate text-[11px] opacity-85">{detail}</span>
    </span>
    {mode.kind === 'stack' && source.stackedOn !== null ? <button type="button" onClick={onTop} onMouseEnter={() => onHover('top')} onMouseLeave={() => onHover(null)} onDragOver={(event) => { event.preventDefault(); onHover('top'); }} onDrop={(event) => { event.preventDefault(); onTop(); }}
      title="Take it out of its stack" className="h-7 shrink-0 rounded-[8px] bg-white/15 px-2 text-caption font-medium hover:bg-white/25">Top level</button> : null}
    <button type="button" onClick={onCancel} title="Cancel (Esc)" className="h-7 shrink-0 rounded-[8px] px-2 text-caption font-medium hover:bg-white/15">Cancel</button>
    {mode.kind === 'stack' || mode.kind === 'head' ? null : <button type="button" onClick={onDone} title="Done (Enter)" className="h-7 shrink-0 rounded-[8px] bg-white px-2.5 text-caption font-semibold" style={{ color: ACCENT }}>Done</button>}
  </motion.div>;
}

/** Project lifecycles the sidebar folds into its Archived projects group. */
const ARCHIVED_PROJECT: Record<string, true> = { archived: true, deleting: true };

const NOTHING: ReadonlySet<string> = new Set();
const ALONE: RowPlace = { stacked: false, fold: null, dimmed: false, elsewhere: false };

/** The narrowest a workspace may get beside the list: with less left for it, the list becomes the Board. */
const ROOM_BESIDE = 420;

/** A project's own row: its agent, its status, what runs on it, and its menu. */
function ProjectAgentRow({ project, selected, archived, open, onOpen, onToggle, actions }: { project: SidebarProject; selected: boolean; archived: boolean; open?: boolean; onOpen?(): void; onToggle?(): void; actions: ReactNode }) {
  const summary = project.baseSummary ?? project.base, released = summary && !summary.closedAt && summary.holder.kind === 'released';
  return <SidebarMenuSubItem data-project={project.id} className="relative">
    <button type="button" aria-current={selected ? 'page' : undefined} aria-expanded={onToggle ? open : undefined} aria-description={project.error ?? undefined} onClick={onToggle ?? onOpen}
      title={[project.name, 'project agent', summary ? `${summaryLabel(summary)}${released ? ' · released' : ''}` : null, project.error].filter(Boolean).join(' · ')}
      className={`flex min-h-8 w-full min-w-0 items-center gap-2 rounded-[10px] px-2 py-1 pr-14 text-left text-[13px] ${selected ? 'bg-active font-medium text-foreground' : 'text-foreground/90 hover:bg-hover'} ${archived ? 'opacity-60' : released ? 'text-muted-foreground' : ''}`}>
      <span className="inline-flex size-4 shrink-0 items-center justify-center">{onToggle ? <ChevronRight width={14} height={14} strokeWidth={1.75} className={open ? 'rotate-90' : ''} /> : summary ? <WorkspaceStatusDot space={summary} /> : <StatusDot color="dim" />}</span>
      {onToggle ? null : <span className="shrink-0">Project agent</span>}
      <span data-project-name="" className={`min-w-0 truncate ${onToggle ? '' : 'text-[12px] text-muted-foreground'}`}>{project.name}</span>
      {released ? <span className="shrink-0 text-caption text-muted-foreground/70">released</span> : null}
      <ProjectMarks project={project} />
      {project.error ? <span className="shrink-0 text-[11.5px] text-destructive">Could not be read</span> : null}
    </button>
    {archived ? null : <span className="absolute right-9 top-1/2 -translate-y-1/2"><StripVolume projectId={project.id} strip={CHATTER_PROJECT_STRIP} name="the project agent" phase={null} /></span>}
    <SidebarMenuActions showOnHover className="top-1">{actions}</SidebarMenuActions>
  </SidebarMenuSubItem>;
}

/** What runs on a project, and that its origin is ahead of its copy. */
function ProjectMarks({ project }: { project: SidebarProject }) {
  return <>{project.operations?.length ? <ProjectOperationsGlyph operations={project.operations} /> : null}{project.remote?.behind ? <BehindOriginGlyph branch={project.base?.branch ?? null} /> : null}</>;
}

/** New workspace: in the one project shown, else in the one picked from a menu. */
function NewWorkspaceButton({ projects, onNew, small }: { projects: readonly SidebarProject[]; onNew(projectId: string): void; small: boolean }) {
  const [only, ...others] = projects;
  if (!only) return null;
  const face = small ? <Plus width={15} height={15} strokeWidth={1.75} /> : <><Plus width={14} height={14} strokeWidth={1.75} />New workspace</>;
  const look = `inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50 ${small ? 'size-7 text-muted-foreground hover:bg-hover hover:text-foreground' : 'h-8 px-3 text-foreground shadow-[inset_0_0_0_1px_var(--border)] hover:bg-hover'}`;
  if (!others.length) return <button type="button" aria-label={`New workspace in ${only.name}`} title={`New workspace in ${only.name}`} onClick={() => onNew(only.id)} className={look}>{face}</button>;
  return <DropdownMenu>
    <DropdownTrigger render={<button type="button" aria-label="New workspace" title="New workspace" className={look} />}>{face}</DropdownTrigger>
    <DropdownContent align="end" className="w-[220px]"><DropdownLabel>New workspace in</DropdownLabel>{projects.map((project, index) => <MenuItem key={project.id} index={index} icon={ProjectGlyph} label={project.name} onSelect={() => onNew(project.id)} />)}</DropdownContent>
  </DropdownMenu>;
}

/** The account sidebar. Stack, relation and phase changes made from it report in the stack pill, with Undo. */
export function AppSidebar(props: AppSidebarProps) {
  // On a phone the sidebar is a sheet over the page: whatever leaves it, for a page or a dialog, closes it first.
  const { isMobile, setOpenMobile } = useSidebar();
  const leaving = <Args extends unknown[]>(act: ((...args: Args) => void) | undefined) => act && isMobile ? (...args: Args): void => { setOpenMobile(false); act(...args); } : act;
  const { onView, onSelectWorkspace } = props;
  return <StackToasts><WithWaits>{(waits) => <SidebarBody {...props} waits={waits} onView={leaving(onView) ?? onView} onSelectWorkspace={leaving(onSelectWorkspace) ?? onSelectWorkspace} onSelectProject={leaving(props.onSelectProject)} onNewWorkspace={leaving(props.onNewWorkspace)}
    onNewProject={leaving(props.onNewProject)} onOpenCommandK={leaving(props.onOpenCommandK)} onOpenSettings={leaving(props.onOpenSettings)} onOpenProjectSettings={leaving(props.onOpenProjectSettings)} onOpenProjectAutomations={leaving(props.onOpenProjectAutomations)} />}</WithWaits></StackToasts>;
}

function SidebarBody({ view, onView, selected, selectedSummary, projects, onSelectProject, onSelectWorkspace, onReleaseMachines, releasePendingSpaceId = null, onArchive, onRestore, onDelete, onRename, onNewWorkspace, onNewProject, onOpenCommandK, onOpenSettings, onOpenProjectSettings, onOpenProjectAutomations, failedAutomationRuns = 0, deployment, onSetRelations, onSetPhase, onChangeStack, onUndoStackChange, onSetPinned, waits }: AppSidebarProps & { waits: Waits | null }) {
  const [folded, setFolded] = useState(readFoldedPhases);
  const [stacks, setStacks] = useState(readStacks);
  const [filter, setFilter] = useState(readWorkFilter);
  const now = useNow(60_000);
  const viewer = useHandle();
  // The footer names the person signed in, not the account: a Member sees their own name.
  const userName = viewer?.viewerName || 'Your account';
  const [storedPicked, setStoredPicked] = useState(readPicked);
  const board = view === 'board', inbox = view === 'inbox';
  // On the board its URL says which projects it shows.
  const picked = (board ? readBoardProjects(new URL(window.location.href)) : null) ?? storedPicked;
  // The board and the Inbox have the whole page. On a phone the sidebar is a sheet over the page, and they the page itself.
  const { width, setWidth, isResizing, isMobile, setOpenMobile } = useSidebar();
  // A page that changes under the open sheet (the board, Back) shows.
  const shownPage = `${view} ${selected?.projectId ?? ''} ${selected?.workspaceId ?? ''}`;
  useEffect(() => { if (isMobile) setOpenMobile(false); }, [shownPage, isMobile]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  // Archived projects start folded; the ones the user opened, not stored.
  const [openArchivedProjects, setOpenArchivedProjects] = useState<ReadonlySet<string>>(new Set());
  const [mode, setMode] = useState<Mode | null>(null);
  const [pickHover, setPickHover] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // The Inbox, and its number, need the account's InboxProvider.
  const inboxed = useContext(InboxSourcesContext) !== null;
  const toast = useStackToast();
  const keepPicked = (next: readonly string[]): void => {
    setStoredPicked(next);
    storePicked(next);
  };
  const pick = (next: readonly string[]): void => {
    keepPicked(next);
    if (board) setBoard(next);
  };
  const toBoard = (): void => { if (!board) openBoard(picked); };
  // The workspace the list opens with: the last one opened, else the board's first.
  const lastOpen = useRef<{ projectId: string; workspaceId: string } | null>(null);
  useEffect(() => { if (selected?.workspaceId) lastOpen.current = { projectId: selected.projectId, workspaceId: selected.workspaceId }; }, [selected?.projectId, selected?.workspaceId]);
  // The list goes on as the board left it, with its project pick.
  const toList = (): void => {
    keepPicked(picked);
    const first = works.toSorted(byWork)[0]?.item;
    foldBoard(lastOpen.current ?? (first ? { projectId: first.workspace.projectId, workspaceId: first.id } : null));
  };
  // The open pane's status shows on its row; the row keeps the directory's last-message preview.
  const shown = projects.map((project) => selectedSummary && selected?.projectId === project.id
    ? selected.workspaceId === null
      ? { ...project, baseSummary: selectedSummary }
      : { ...project, workspaces: project.workspaces.map((workspace) => workspace.id === selected.workspaceId ? { ...workspace, summary: { ...selectedSummary, preview: selectedSummary.preview ?? workspace.summary?.preview ?? null, goal: selectedSummary.goal ?? workspace.summary?.goal ?? null, guide: workspace.summary?.guide ?? null, asked: workspace.summary?.asked ?? null, work: workspace.summary?.work ?? null, picture: workspace.summary?.picture ?? null, pulls: workspace.summary?.pulls ?? [], stateSince: workspace.summary?.stateSince ?? null, waitingSince: workspace.summary?.waitingSince ?? null, handleHolders: workspace.summary?.handleHolders ?? [] } } : workspace) }
    : project);
  const active = shown.filter((project) => !ARCHIVED_PROJECT[project.lifecycle ?? '']);
  const archivedProjects = shown.filter((project) => ARCHIVED_PROJECT[project.lifecycle ?? '']);
  const archivedOpen = showArchivedProjects || archivedProjects.some((project) => project.id === selected?.projectId);
  const collapseArchivedProject = (projectId: string, collapse: boolean): void => {
    const next = new Set(openArchivedProjects);
    if (collapse) next.delete(projectId);
    else next.add(projectId);
    setOpenArchivedProjects(next);
  };
  const { active: starsEnabled, starredIds, starredOrder, toggleStar } = usePersonalStars();
  const { state: recentState, setLimit: setRecentLimit } = useRecentSessions();
  const everyItem = active.flatMap((project) => project.workspaces.filter((workspace) => !workspace.closedAt).map((workspace) => rowItem(workspace, project.graph, viewer, starredIds)));
  const everyById = new Map(everyItem.map((item) => [item.id, item]));
  const openIds = new Set(everyById.keys());
  const starredItems = starredOrder
    .map((id) => everyById.get(id))
    .filter((item): item is RowItem => item !== undefined);
  const recentItems = visibleRecentSessions(recentState, starredIds, openIds)
    .map((entry) => ({ entry, item: everyById.get(entry.workspaceId) }))
    .filter((pair): pair is { entry: typeof pair.entry; item: RowItem } => pair.item !== undefined);
  const pickedIds = picked.filter((id) => active.some((project) => project.id === id));
  const scoped = active.filter((project) => !pickedIds.length || pickedIds.includes(project.id));
  const everyWork = workOf(active.map((project) => ({ name: project.name, items: everyItem.filter((item) => item.workspace.projectId === project.id), pullRequests: project.graph?.pullRequests ?? {} })), waits, viewer?.nameOf ?? null, now);
  const workById = new Map(everyWork.map((work) => [work.item.id, work]));
  const works = everyWork.filter(({ item }) => scoped.some((project) => project.id === item.workspace.projectId));
  const modeProject = mode ? shown.find((project) => project.id === mode.projectId) : undefined;
  const modeItems = modeProject ? modeProject.workspaces.filter((workspace) => !workspace.closedAt).map((workspace) => rowItem(workspace, modeProject.graph, viewer, starredIds)) : [];
  const source = mode ? modeItems.find((item) => item.id === mode.id) : undefined;
  const leave = (): void => { setMode(null); setPickHover(null); };
  // The workspace being chosen for left the list (archived, deleted): nothing is left to choose for.
  useEffect(() => { if (mode && !source) leave(); });
  // A stack collapsed in the list stays so while its member opened from the pile (`keepFolded`), or collapsed while selected,
  // shows; a member opened any other way (its URL, search, a pill, the Board) expands its stack.
  const keepFolded = useRef<string | null>(null);
  const everyRun = runsOf(everyWork, 'all');
  const foldStack = (key: string, open: boolean, where: 'list' | 'board'): void => {
    const next = { collapsed: new Set(stacks.collapsed), open: new Set(stacks.open) };
    if (where === 'list') { if (open) next.collapsed.delete(key); else { next.collapsed.add(key); keepFolded.current = selected?.workspaceId ?? null; } }
    else if (open) next.open.add(key);
    else next.open.delete(key);
    setStacks(next);
    storeStacks(next);
  };
  const hiddenIn = everyRun.find(({ key, members }) => stacks.collapsed.has(key) && members.some(({ item }) => item.id === selected?.workspaceId))?.key ?? null;
  useEffect(() => {
    if (!selected?.workspaceId || keepFolded.current === selected.workspaceId) return;
    keepFolded.current = null;
    if (hiddenIn) foldStack(hiddenIn, true, 'list');
  }, [selected?.workspaceId, hiddenIn]);
  const edit: EditRelations | null = onSetRelations ? (item, after, text) => {
    const before = relationsOf(item);
    void onSetRelations(item.id, after, before).then(
      (applied) => toast.applied(text, async () => { await onSetRelations(item.id, before, applied); }),
      (failure: unknown) => toast.refused(failure, 'Change relations'),
    );
  } : null;
  const pin = onSetPinned ? (item: RowItem, pinned: boolean): void => {
    void onSetPinned(item.id, pinned).then(
      () => toast.applied(pinned ? `${item.name} is pinned below the project agent` : `${item.name} is back in ${item.phase ? PHASE_LABEL[item.phase] : 'its phase'}`, () => onSetPinned(item.id, !pinned)),
      (failure: unknown) => toast.refused(failure, pinned ? 'Pin the workspace' : 'Unpin the workspace'),
    );
  } : null;
  const move: MovePhase | null = onSetPhase ? (item, phase) => {
    const previous = item.phase;
    // A pinned workspace put into a phase leaves its place beside the project agent; Undo puts it back there.
    if (item.pinned && onSetPinned) {
      void (async () => {
        await onSetPinned(item.id, false);
        if (phase !== previous) await onSetPhase(item.workspace.projectId, item.id, phase, previous);
      })().then(() => toast.applied(`${item.name} moved to ${PHASE_LABEL[phase]}`, async () => {
        if (previous !== null && phase !== previous) await onSetPhase(item.workspace.projectId, item.id, previous, phase);
        await onSetPinned(item.id, true);
      }), (failure: unknown) => toast.refused(failure, 'Change phase'));
      return;
    }
    void onSetPhase(item.workspace.projectId, item.id, phase, previous).then(
      // A phase that was never read has nothing to go back to: the move is reported without Undo.
      () => toast.applied(`${item.name} moved to ${PHASE_LABEL[phase]}`, previous === null ? null : () => onSetPhase(item.workspace.projectId, item.id, previous, phase)),
      (failure: unknown) => toast.refused(failure, 'Change phase'),
    );
  } : null;
  // Leave and Disband compute their moves from what the list last read and send them as `expected`; the pill says what
  // moved, with an Undo that puts back what nobody moved since.
  const change: ChangeStack | null = onChangeStack && onUndoStackChange ? (head, newHead) => {
    const projectId = head.workspace.projectId;
    const project = shown.find((candidate) => candidate.id === projectId);
    const restack = project ? restackItems(project) : [];
    const expected = newHead ? leaveStack(restack, head.id, newHead.id) : disbandStack(restack, head.id);
    const open = restack.filter((workspace) => workspace.open);
    void onChangeStack(projectId, head.id, newHead?.id ?? null, expected).then(
      (changed) => toast.applied(stackChangedText(head.name, newHead !== null, changed.moved, open), async () => stackPutBackText(head.name, newHead !== null, await onUndoStackChange(projectId, head.id, changed.moved))),
      (failure: unknown) => toast.refused(failure, newHead ? 'Leave the stack' : 'Disband the stack'),
    );
  } : null;
  // The pill says the archive started, with Undo, and once it ran what moved. An Undo before then waits for it.
  const archive = onArchive ? async (spaceId: string): Promise<void> => {
    const started = await onArchive(spaceId);
    if (!started) return;
    const project = shown.find((candidate) => candidate.workspaces.some((workspace) => workspace.id === spaceId));
    const name = project?.workspaces.find((workspace) => workspace.id === spaceId)?.name ?? spaceId;
    const open = (project?.workspaces ?? []).filter((workspace) => !workspace.closedAt && workspace.id !== spaceId)
      .map((workspace) => ({ id: workspace.id, name: workspace.name, stackedOn: project?.graph?.relations[workspace.id]?.stackedOn ?? null }));
    reportArchive(toast, name, started, (moved) => archivedText(name, moved, open));
  } : undefined;
  const done = (): void => {
    if (!mode || !source || mode.kind === 'stack' || mode.kind === 'head') return;
    leave();
    const was = mode.kind === 'waits' ? source.dependsOn : source.relatedTo;
    if (was.length === mode.draft.length && was.every((id) => mode.draft.includes(id))) return;
    const named = mode.draft.map((id) => modeItems.find((item) => item.id === id)?.name ?? id).join(', ') || 'nothing';
    edit?.(source, mode.kind === 'waits' ? { ...relationsOf(source), dependsOn: mode.draft } : { ...relationsOf(source), relatedTo: mode.draft }, `${source.name} ${mode.kind === 'waits' ? 'waits on' : 'related to'} ${named}`);
  };
  const picker: Picker = {
    mode, hover: pickHover, setHover: setPickHover, dragging, setDragging, leave,
    start: (item, kind) => {
      toast.clear();
      setPickHover(null);
      setMode({ kind, projectId: item.workspace.projectId, id: item.id, draft: kind === 'stack' ? item.stackedOn ? [item.stackedOn] : [] : kind === 'waits' ? item.dependsOn : kind === 'related' ? item.relatedTo : [] });
    },
    pick: (id) => {
      if (!mode || !source) return;
      if (id === mode.id) { if (mode.kind === 'stack' || mode.kind === 'head') leave(); else done(); return; }
      if (id === 'top') {
        if (mode.kind !== 'stack') return;
        leave();
        if (source.stackedOn !== null) edit?.(source, { ...relationsOf(source), stackedOn: null }, `${source.name} back at the top level`);
        return;
      }
      const chosen = modeItems.find((item) => item.id === id);
      if (mode.kind === 'head') {
        if (!chosen || !modeProject || headRefusal(restackItems(modeProject), source, id)) return;
        leave();
        change?.(source, chosen);
        return;
      }
      if (!chosen || pickRefusal(modeItems, mode.kind, source, chosen)) return;
      if (mode.kind !== 'stack') { setMode({ ...mode, draft: mode.draft.includes(id) ? mode.draft.filter((other) => other !== id) : [...mode.draft, id] }); return; }
      leave();
      if (source.stackedOn !== chosen.id) edit?.(source, { ...relationsOf(source), stackedOn: chosen.id }, `${source.name} on ${chosen.name}`);
    },
  };
  // Settings covers the sidebar, which stays mounted: its keys are not the sidebar's.
  const onScreen = usePaneActive();
  useEffect(() => {
    if (!mode || !onScreen) return;
    const key = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') leave();
      // Enter applies the draft; it does not also click the focused row.
      if (event.key === 'Enter') { event.preventDefault(); done(); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  // The board and the Inbox have the page; the list has the width a drag left it. The edge sets the width live while it moves. The kit
  // provider resets the width to its own prop in its mount effect, which runs after this component's: the width is set
  // once the effects of the render have run.
  const [listWidth, setListWidth] = useState(width);
  const wanted = board || inbox ? '100%' : listWidth;
  useEffect(() => { if (!isResizing && width !== wanted) queueMicrotask(() => setWidth(wanted)); });
  // B opens and folds the board.
  useEffect(() => {
    if (!onScreen) return;
    const key = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || mode || typing(event.target)) return;
      if (event.key === 'b' || event.key === 'B') { event.preventDefault(); if (board) toList(); else toBoard(); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const release = (released: number): void => {
    if (window.innerWidth - released < ROOM_BESIDE) { if (!inbox) toBoard(); return; }
    setListWidth(`${released}px`);
    if (board || inbox) toList();
  };
  // Merged work archived in one go: one pill for all of it, whose Undo brings all of it back.
  const allows = useContext(ProjectPermissionContext);
  const archiveAll = onArchive ? async (rows: readonly { key: string; name: string }[]): Promise<void> => {
    toast.applied(`Archiving ${rows.length} workspaces…`, null);
    const started: { name: string; archive: SidebarArchive }[] = [], failed: string[] = [];
    for (const { key, name } of rows) {
      const archive = await onArchive(key);
      if (archive) started.push({ name, archive });
      else failed.push(name);
    }
    const ended = await Promise.allSettled(started.map(({ archive }) => archive.done));
    failed.push(...started.filter((_, index) => ended[index]?.status === 'rejected').map(({ name }) => name));
    const archived = started.filter((_, index) => ended[index]?.status === 'fulfilled');
    const missed = failed.length ? `Not archived: ${failed.join(', ')}` : '';
    if (!archived.length) { toast.refused(new Error(missed), 'Archive workspaces'); return; }
    const leaving = archived.filter(({ archive }) => archive.stays !== null).map(({ name }) => name);
    toast.applied([`${archived.length} archived`, ...missed ? [missed] : [], ...leaving.length ? [`Files in no commit stay on computers: ${leaving.join(', ')}`] : []].join('. '), async () => {
      const kept: string[] = [];
      for (const { name, archive } of archived) await archive.undo().catch(() => { kept.push(name); });
      return kept.length ? `${archived.length - kept.length} restored. Still archived: ${kept.join(', ')}.` : `${archived.length} restored`;
    }, leaving.length > 0);
  } : null;
  const chooseFilter = (next: WorkFilter): void => { setFilter(next); storeWorkFilter(next); };
  const toggleGroup = (phase: string): void => {
    const next = new Set(folded);
    if (!next.delete(phase)) next.add(phase);
    setFolded(next);
    storeFoldedPhases(next);
  };
  const phasePermission = useContext(PhasePermissionContext);
  const itemsOf = (item: RowItem): readonly RowItem[] => everyItem.filter((other) => other.workspace.projectId === item.workspace.projectId);
  const phaseWhy = (item: RowItem, phase: WorkspaceView['phase']): string | null => phasePermission(item.workspace.projectId, workById.get(item.id)?.project ?? '', phase) ?? phaseRefusal(itemsOf(item), item, phase);
  const boardMove = move ? ({ item }: Work, to: Destination): void => {
    if (to === 'pinned') { pin?.(item, true); return; }
    const why = phaseWhy(item, to);
    if (why) toast.refused(new Error(why), 'Change phase');
    else move(item, to);
  } : null;

  // A name is edited where its menu was opened; a card has no field for it, so its row shows for that while.
  const [renaming, setRenaming] = useState<{ id: string; section: Section } | null>(null);
  const [archivedShown, setArchivedShown] = useState(false);
  const restack = modeProject ? restackItems(modeProject) : [];
  // Leaving, the member archiving would promote: the first of the head's open direct members in sibling order.
  const nextInLine = mode?.kind === 'head' ? modeItems.filter((item) => item.stackedOn === mode.id).toSorted(stackSiblingOrder)[0]?.id ?? null : null;
  const modeName = (id: string): string => modeItems.find((item) => item.id === id)?.name ?? id;
  const targetOf = (item: RowItem, archivedRow: boolean): Target | null => {
    if (!mode) return null;
    if (!source || item.workspace.projectId !== mode.projectId) return { role: 'refused', why: 'in another project' };
    if (item.id === mode.id) return { role: 'source' };
    if (archivedRow) return { role: 'refused', why: 'archived' };
    const why = mode.kind === 'head' ? headRefusal(restack, source, item.id) : pickRefusal(modeItems, mode.kind, source, item);
    return why ? { role: 'refused', why } : { role: 'choice', chosen: mode.draft.includes(item.id) };
  };
  /** A row's last line while choosing: what the change would make of the source, why a row can't be chosen, and what the
   * member under the pointer would head. */
  const choosingLine = (item: RowItem, target: Target | null): ReactNode => {
    if (!mode || !target) return null;
    if (target.role === 'refused') return <><Lock01 width={11} height={11} className="shrink-0" /><span className="truncate">{target.why}</span></>;
    const into = pickHover === null || pickHover === 'top' ? null : modeName(pickHover), named = mode.draft.map(modeName).join(', ') || 'nothing';
    const onto = mode.kind === 'head' ? leaveStack(restack, mode.id, item.id).slice(1).map((step) => modeName(step.workspaceId)) : [];
    const text = target.role === 'choice' ? mode.kind === 'head' && pickHover === item.id ? `heads the stack${onto.length ? ` · ${new Intl.ListFormat('en', { type: 'conjunction' }).format(onto)} ${onto.length === 1 ? 'moves' : 'move'} onto it` : ''}` : item.id === nextInLine ? 'next in line' : null
      : mode.kind === 'stack' ? pickHover === 'top' ? 'to the top level' : into ? `on ${into}` : 'choosing where it stacks…'
      : mode.kind === 'head' ? into ? `to the top level, open · ${into} heads the stack` : 'choosing who heads its stack next…'
      : mode.kind === 'waits' ? `waits on ${named}` : `related to ${named}`;
    return text === null ? null : <span className="truncate" style={{ color: ACCENT }}>{text}</span>;
  };
  /** Where a workspace stands against its parent's branch, or its base's; and the names around it. */
  const placeOf = (item: RowItem): { parent: string | null; position: StackPosition | null; waits: readonly string[]; blocks: readonly string[] } => {
    const project = shown.find(({ id }) => id === item.workspace.projectId), others = itemsOf(item), nameOf = (id: string) => others.find((other) => other.id === id)?.name ?? [];
    const under = item.stackedOn === null ? undefined : project?.workspaces.find(({ id }) => id === item.stackedOn);
    return { parent: under?.name ?? null, position: under ? stackPosition(item.position, under) : baseResetPosition(item.position),
      // The stack says it already where a parent is waited on too.
      waits: item.dependsOn.filter((id) => id !== item.stackedOn).flatMap(nameOf), blocks: blocks(others, item.id).filter((id) => others.find((other) => other.id === id)?.stackedOn !== item.id).flatMap(nameOf) };
  };
  const stackLine = ({ item }: Work): StackLine | null => {
    const { parent, position, waits, blocks } = placeOf(item);
    if (!parent && !position && !waits.length && !blocks.length && !item.aheadOfParent) return null;
    return { text: parent ? `On ${parent}` : '', position, ahead: item.aheadOfParent, waits, blocks };
  };
  const kinOf = ({ item }: Work): ReadonlySet<string> => { const light = lit(itemsOf(item), item.id); return new Set([...light?.upstream ?? [], ...light?.downstream ?? []]); };

  const startRename = (item: RowItem, section: Section) => onRename && !item.summary?.creation ? () => setRenaming({ id: item.id, section }) : undefined;
  const menuOf = (item: RowItem, section: Section, archivedRow = false): ReactNode => {
    const editable = !archivedRow && item.known, projectId = item.workspace.projectId;
    const restackOnto = item.stackedOn && item.position?.parentMerged === 'merged' ? item.position.baseBranch : null;
    const stack: StackAction[] = edit && editable ? [
      { key: 'stack', label: 'Stack on…', icon: StackGlyph, act: () => picker.start(item, 'stack') },
      ...(item.stackedOn ? [{ key: 'unstack', label: 'Remove from stack', icon: UnstackGlyph, act: () => edit(item, { ...relationsOf(item), stackedOn: null }, `${item.name} back at the top level`) }] : []),
      ...(restackOnto ? [{ key: 'restack', label: `Restack onto ${restackOnto}`, icon: ReopenGlyph, act: () => edit(item, { ...relationsOf(item), stackedOn: null }, `${item.name} is measured against ${restackOnto} now; its branch is untouched`) }] : []),
      { key: 'waits', label: 'Waits on…', icon: WaitsGlyph, act: () => picker.start(item, 'waits') },
      { key: 'related', label: 'Related to…', icon: RelatedGlyph, act: () => picker.start(item, 'related') },
    ] : [];
    // A head also hands its stack on, disbands it, and collapses it to a pile.
    const head = !(item.stackedOn && everyById.has(item.stackedOn)) && itemsOf(item).some((other) => other.stackedOn === item.id);
    if (head && change && editable) stack.push({ key: 'leave', label: 'Leave the stack…', icon: LeaveGlyph, act: () => picker.start(item, 'head') }, { key: 'disband', label: 'Disband the stack', icon: DisbandGlyph, act: () => change(item, null) });
    const run = archivedRow ? undefined : everyRun.find((each) => each.head.item.id === item.id && each.members.length > 0);
    if (run) {
      const where = section === 'card' ? 'board' : 'list', open = where === 'board' ? stacks.open.has(run.key) : !stacks.collapsed.has(run.key);
      stack.push({ key: 'fold', label: open ? 'Collapse the stack' : 'Expand the stack', icon: open ? CollapseGlyph : ExpandGlyph, act: () => foldStack(run.key, !open, where) });
    }
    const phase: PhaseSection | undefined = move && editable ? { current: item.pinned ? null : item.phase, refusal: (next) => phaseWhy(item, next), onSet: (next) => move(item, next) } : undefined;
    return <SpaceMenu space={item.workspace} projectId={projectId} kind="workspace" summary={item.summary} deployment={deployment} onReleaseMachines={onReleaseMachines} releasePendingSpaceId={releasePendingSpaceId} onArchive={archive} onRestore={onRestore} onDelete={onDelete} onRename={startRename(item, section)} starred={item.starred} onToggleStar={starsEnabled && !archivedRow ? () => toggleStar(item.id) : undefined} pinned={item.pinned} onTogglePin={pin && !archivedRow ? () => pin(item, !item.pinned) : undefined} phase={phase} stack={stack} />;
  };
  const row = (work: Work, { archived: archivedRow = false, shortcut, place = ALONE }: { archived?: boolean; shortcut?: 'starred' | 'recent'; place?: RowPlace } = {}): ReactNode => {
    const { item } = work, { summary } = item, projectId = item.workspace.projectId, choosing = shortcut ? null : targetOf(item, archivedRow), { parent, position, waits, blocks } = placeOf(item);
    const released = summary?.holder.kind === 'released' && !summary.closedAt, editable = !archivedRow && item.known && !shortcut, section = shortcut ?? 'row', rename = startRename(item, section), runKey = `${projectId}/${item.id}`;
    const near = shortcut || mode || focus?.projectId !== projectId ? 'none' : relation(focus.light, item.id), kin = near === 'focus' || near === 'unrelated' && !focus?.fades ? 'none' : near;
    const title = choosing?.role === 'refused' ? choosing.why : [item.name, `${item.branch} · ${summary ? summaryLabel(summary) : 'Status unknown'}${released ? ' · released' : ''}`,
      parent ? `on ${parent}${position?.short ? ` · ${position.short}` : ''}` : position ? `${position.short}: ${position.text}. To move it: ${position.command}` : null].filter(Boolean).join(' · ');
    return <WorkspaceRow key={`${shortcut ?? ''}${item.id}`} work={work} now={now} project={scoped.length > 1 || archivedRow && !scoped.some(({ id }) => id === projectId) ? work.project : null} inset={shortcut ? INSET.shortcut : place.stacked ? INSET.stacked : INSET.first} dimmed={place.dimmed} kin={kin} selected={selected?.workspaceId === item.id} title={title} target={choosing} shortcutSection={shortcut}
      fold={place.fold && !mode ? <StackFold name={item.name} open={place.fold.open} onToggle={() => foldStack(runKey, !place.fold?.open, 'list')} /> : null}
      onHover={(id) => { if (shortcut) return; setHovered(id); if (mode) setPickHover(id && choosing?.role === 'choice' ? id : null); }}
      onClick={() => { if (!mode) onSelectWorkspace(item.workspace); else if (!shortcut) picker.pick(item.id); }}
      meta={archivedRow ? null : <>{parent ? <StackCaption parent={parent} position={position} /> : null}<PrChips pulls={work.pulls} /><StackMarker position={position} ahead={item.aheadOfParent} /><LabelText waits={waits} blocks={blocks} />{shortcut || place.elsewhere ? <PhaseTag phase={item.phase} /> : null}</>}
      override={dragging !== null && (archivedRow || work.state === 'quiet') ? null : choosingLine(item, choosing)}
      renaming={renaming?.id === item.id && (renaming.section === section || renaming.section === 'card' && !shortcut) && onRename ? { onDone: (name) => { setRenaming(null); if (name !== null && name !== item.name) void onRename(item.id, name); } } : undefined} onStartRename={rename}
      volume={archivedRow || shortcut ? null : <StripVolume projectId={projectId} strip={item.id} name={item.name} phase={item.phase} className="absolute bottom-[6px] right-2 z-10 flex" />}
      drag={edit && editable ? { draggable: !mode && renaming?.id !== item.id, start: () => { setDragging(item.id); picker.start(item, 'stack'); }, drop: () => { if (dragging) picker.pick(item.id); setDragging(null); }, end: () => { setDragging(null); if (dragging) leave(); } } : undefined}
      flags={<>{place.fold ? <HeadTag /> : null}{item.starred && shortcut !== 'starred' ? <Star01 width={11} height={11} strokeWidth={2} className="shrink-0 fill-amber-400 text-amber-500" aria-label="Starred" /> : null}{item.workspace.definition?.remote?.behind ? <BehindOriginGlyph branch={item.branch} /> : null}{launchedFrom(deployment, item.id) ? <LaunchedGlyph /> : null}{released ? <span className="shrink-0 text-muted-foreground/70">released</span> : null}</>}
      actions={menuOf(item, section, archivedRow)} />;
  };
  // The row under the pointer lights what it sits on and holds up and fades its project's other rows; the open workspace
  // only tints them, so working inside a stack fades nothing. One with nothing around it lights nothing.
  const lightOf = (id: string | null | undefined, fades: boolean): { projectId: string; light: Lit; fades: boolean } | null => {
    const item = everyById.get(id ?? ''), light = item && !mode ? lit(itemsOf(item), item.id) : null;
    return item && light && light.upstream.size + light.downstream.size > 0 ? { projectId: item.workspace.projectId, light, fades } : null;
  };
  const focus = lightOf(hovered, true) ?? lightOf(selected?.workspaceId, false);

  const projectMenu = (project: SidebarProject, archivedProject = false): ReactNode => <SpaceMenu space={project.base ?? project} projectId={project.id} kind="project" summary={project.baseSummary ?? project.base} deployment={deployment} onReleaseMachines={onReleaseMachines} releasePendingSpaceId={releasePendingSpaceId} onArchive={archive} onRestore={onRestore}
    onInspect={onSelectProject ? () => onSelectProject(project.id) : undefined} onNewWorkspace={onNewWorkspace && !archivedProject ? () => onNewWorkspace(project.id) : undefined} onOpenProjectSettings={onOpenProjectSettings ? () => onOpenProjectSettings(project.id) : undefined} onOpenAutomations={onOpenProjectAutomations ? () => onOpenProjectAutomations(project.id) : undefined} />;
  const agentRow = (project: SidebarProject, archivedProject = false): ReactNode => <ProjectAgentRow key={project.id} project={project} archived={archivedProject} selected={selected?.workspaceId === null && selected.projectId === project.id && !mode} onOpen={() => { if (!mode) onSelectProject?.(project.id); }} actions={projectMenu(project, archivedProject)} />;
  // Each project shown has its agent on top, with its pinned workspaces; under a filter, those of them it shows.
  const agentWork = new Map(active.flatMap((project) => workOf([{ name: project.name, items: [{ ...rowItem({ id: project.id, projectId: project.id, name: 'Project agent', branch: project.base?.branch ?? '', closedAt: null, ...((project.baseSummary ?? project.base) ? { summary: project.baseSummary ?? project.base } : {}) }, undefined, viewer, starredIds), pinned: true }], pullRequests: {} }], waits, viewer?.nameOf ?? null, now).map((work): [string, Work] => [project.id, work])));
  const shownRuns = runsOf(works, filter);
  const standing = scoped.flatMap((project): Standing[] => {
    const agent = agentWork.get(project.id) ?? null, pinned = shownRuns.filter(({ head: { item } }) => item.pinned && item.workspace.projectId === project.id), here = agent && shows(agent, filter) ? agent : null;
    return here || pinned.length ? [{ id: project.id, name: project.name, agent: here, pinned, marked: Boolean(project.operations?.length || project.error) }] : [];
  });
  const archivedOf = (project: SidebarProject): Work[] => workOf([{ name: project.name, items: project.workspaces.filter((workspace) => !!workspace.closedAt || !!ARCHIVED_PROJECT[project.lifecycle ?? '']).map((workspace) => rowItem(workspace, undefined, viewer, starredIds)), pullRequests: {} }], waits, null, now);
  const archivedWorks = scoped.flatMap(archivedOf), archivedOpenRows = archivedShown || archivedWorks.some(({ item }) => item.id === selected?.workspaceId);
  const fold = (label: string, count: number, open: boolean, onToggle: () => void): ReactNode => <button type="button" aria-expanded={open} onClick={onToggle} className="flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-left text-[12.5px] text-muted-foreground hover:bg-hover hover:text-foreground"><ArchiveGlyph size={14} strokeWidth={1.5} /><span>{label}</span><span className="tabular-nums">{count}</span></button>;
  // A short window has no room to hold these above the phases: they scroll away with the list.
  const shortcuts = starredItems.length || recentItems.length ? <div data-sidebar-sticky-shortcuts className="sticky top-0 z-20 flex max-h-[38vh] shrink-0 flex-col gap-1 overflow-y-auto border-b border-border bg-background pb-1.5 shadow-[0_6px_14px_-6px_rgba(0,0,0,0.45)] [@media(max-height:600px)]:static [@media(max-height:600px)]:max-h-none">
    {starredItems.length ? <section aria-label="Starred"><h3 className="px-2 pb-0.5 pt-1 text-[12px] font-semibold text-muted-foreground">Starred</h3><ul>{starredItems.flatMap((item) => { const work = workById.get(item.id); return work ? [row(work, { shortcut: 'starred' })] : []; })}</ul></section> : null}
    {recentItems.length ? <section aria-label="Recent"><div className="flex items-center justify-between px-2 pb-0.5 pt-1"><h3 className="text-[12px] font-semibold text-muted-foreground">Recent</h3>
      <select aria-label="Recent sessions limit" value={recentState.limit} onChange={(event) => { const next = RECENT_LIMIT_OPTIONS.find((count) => count === Number(event.target.value)); if (next) setRecentLimit(next); }} className="h-5 rounded bg-transparent px-1 text-[11px] text-muted-foreground hover:bg-hover hover:text-foreground focus:outline-none">
        {RECENT_LIMIT_OPTIONS.map((count) => <option key={count} value={count}>Last {count}</option>)}
      </select></div><ul>{recentItems.flatMap(({ item }) => { const work = workById.get(item.id); return work ? [row(work, { shortcut: 'recent' })] : []; })}</ul></section> : null}
  </div> : null;
  const openWork = ({ item }: Work): void => { if (item.id === item.workspace.projectId) onSelectProject?.(item.id); else onSelectWorkspace(item.workspace); };
  // While a menu's choice is made, the list is that project's rows, all of them, no stack folded. A dragged row keeps the
  // list as it is, line for line: the browser ends a drag whose row moves away under the pointer.
  const choosing = mode !== null && dragging === null, renamingCard = renaming?.section === 'card';
  const spot = mode?.kind === 'stack' && source && pickHover ? landing(everyWork.filter(({ item }) => item.workspace.projectId === mode.projectId), source.id, pickHover) : null;
  const page = <WorkBoard key={board ? 'board' : 'list'} works={choosing ? everyWork.filter(({ item }) => item.workspace.projectId === mode.projectId) : works} filter={choosing ? 'all' : filter} whole={choosing || renamingCard} projects={scoped.length > 1}
    stage={choosing || renamingCard ? 'rows' : isMobile ? board ? 'cards' : 'rows' : undefined} firstWidth={board ? typeof window === 'undefined' ? 1280 : window.innerWidth : 300} selectedId={board ? null : selected?.workspaceId ?? null}
    folded={choosing || renamingCard ? NOTHING : folded} onFold={toggleGroup} onOpen={openWork} onAct={(work) => { if (work.line && inboxed) openInboxLine(work.line.key); else openWork(work); }}
    onMove={boardMove} refusal={({ item }, to) => to === 'pinned' ? pin ? null : 'Workspaces can’t be pinned here' : phaseWhy(item, to)} stackOf={stackLine} kinOf={kinOf} menu={({ item }) => { const project = active.find(({ id }) => id === item.id); return project ? projectMenu(project) : menuOf(item, 'card'); }} volume={({ item }) => <StripVolume projectId={item.workspace.projectId} strip={item.id === item.workspace.projectId ? CHATTER_PROJECT_STRIP : item.id} name={item.name} phase={item.phase} />} row={(work, place) => row(work, { place })}
    stacks={choosing ? { collapsed: NOTHING, open: stacks.open } : stacks} onStack={foldStack} onPile={(work) => { keepFolded.current = work.item.id; openWork(work); }}
    landing={spot && source ? { after: spot.after, ghost: <Ghost key="landing" source={source} parent={modeItems.find(({ id }) => id === pickHover)} carried={stackBelow(modeItems, source.id).length} stacked={spot.stacked} /> } : null}
    before={board || choosing ? null : shortcuts} standing={choosing ? works.some(({ item }) => item.pinned && item.workspace.projectId === mode.projectId) ? standing.filter(({ id }) => id === mode.projectId).map((project) => ({ ...project, agent: null, pinned: everyRun.filter(({ head: { item } }) => item.pinned && item.workspace.projectId === mode.projectId) })) : [] : standing}
    agentRow={({ id, agent }) => { const project = active.find((candidate) => candidate.id === id); return agent && project ? agentRow(project) : null; }}
    after={board || choosing ? null : <div className="mt-3 flex flex-col">
      {archivedWorks.length ? fold('Archived', archivedWorks.length, archivedOpenRows, () => setArchivedShown((value) => !value)) : null}
      {archivedOpenRows ? <ul>{archivedWorks.map((work) => row(work, { archived: true }))}</ul> : null}
      {archivedProjects.length && !pickedIds.length ? fold('Archived projects', archivedProjects.length, archivedOpen, () => setShowArchivedProjects((value) => !value)) : null}
      {archivedOpen && !pickedIds.length ? <ul>{archivedProjects.map((project) => { const open = openArchivedProjects.has(project.id) || selected?.projectId === project.id; return <Fragment key={project.id}>
        <ProjectAgentRow project={project} archived selected={false} open={open} onToggle={() => collapseArchivedProject(project.id, open)} actions={projectMenu(project, true)} />
        {open ? <>{agentRow(project, true)}{archivedOf(project).map((work) => row(work, { archived: true }))}</> : null}
      </Fragment>; })}</ul> : null}
    </div>} />;
  const filters = <FilterBar page={board} projects={active} works={works} everyWork={everyWork} filter={filter} onFilter={chooseFilter} picked={pickedIds} onPick={pick} resting={choosing}
    marks={(id) => { const project = active.find((candidate) => candidate.id === id); return project ? <><ProjectMarks project={project} />{project.error ? <span className="shrink-0 text-[11px] text-destructive" title={project.error}>Could not be read</span> : null}</> : null; }}
    menu={(id) => { const project = active.find((candidate) => candidate.id === id); return project ? projectMenu(project) : null; }}
    onNewProject={onNewProject}
    add={onNewWorkspace ? <NewWorkspaceButton projects={scoped} onNew={onNewWorkspace} small={!board || isMobile} /> : null} />;
  return <Sidebar ref={scroller} variant="inset" rail={false} collapsible={isMobile && (board || inbox) ? 'none' : undefined}>
    {isMobile ? null : <SidebarEdge room={ROOM_BESIDE} onRelease={release} />}
    <SidebarHeader>
      <div className={board || inbox ? 'flex items-center gap-3 max-md:flex-wrap max-md:gap-y-2' : undefined}>
        <div className={board || inbox ? 'relative w-[280px] shrink-0 max-md:w-full' : 'relative'}>
          <nav aria-label="Navigate" aria-hidden={mode ? true : undefined} className={`flex items-center justify-between gap-1 px-0.5 transition-opacity duration-200 ${mode ? 'pointer-events-none opacity-0' : ''}`}>
            <BoardRailButton active={board} onClick={toBoard} />
            {inboxed ? <InboxButton active={inbox} onClick={() => onView('inbox')} /> : null}
            {NAV.map((item) => {
              const label = PRODUCT_ROUTE_LABELS[item.view];
              const active = view === item.view;
              const failed = item.view === 'automations' && failedAutomationRuns > 0;
              return <Tooltip key={label} content={failed ? `${label} · ${failedAutomationRuns} ${failedAutomationRuns === 1 ? 'run' : 'runs'} failed today` : label} side="bottom">
                <button type="button" aria-label={label} aria-current={active ? 'page' : undefined} onClick={() => item.view === 'settings' ? onOpenSettings?.() : onView(item.view)}
                  className={`relative flex size-7 items-center justify-center rounded-lg hover:bg-hover hover:text-foreground ${active ? 'bg-active text-foreground' : 'text-muted-foreground'}`}>
                  <item.icon size={16} strokeWidth={1.5} />
                  {failed ? <span className="absolute right-1 top-1 size-1.5 rounded-full" style={{ background: STATUS_COLOR.red }} /> : null}
                </button>
              </Tooltip>;
            })}
            {onOpenCommandK ? <Tooltip content="Search or ask GitSpace (⌘K)" side="bottom">
              <button type="button" aria-label="Search or ask GitSpace" onClick={onOpenCommandK}
                className="relative flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-hover hover:text-foreground">
                <SearchMd size={16} strokeWidth={1.5} />
              </button>
            </Tooltip> : null}
          </nav>
          <AnimatePresence initial={false}>
            {mode && source ? <PickerBar mode={mode} source={source} items={modeItems} restack={modeProject ? restackItems(modeProject) : []} hover={pickHover} onHover={setPickHover} onTop={() => { picker.pick('top'); setDragging(null); }} onCancel={leave} onDone={done}
              onReveal={() => scroller.current?.querySelector(`[data-workspace="${CSS.escape(mode.id)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })} /> : null}
          </AnimatePresence>
        </div>
        {board || inbox ? <BoardHeader onSidebarView={isMobile ? null : toList} /> : null}
      </div>
    </SidebarHeader>

    {board ? <div className="flex min-h-0 flex-1 flex-col">{filters}{page}</div>
      : inbox ? inboxed ? <InboxPage open={readOpenLine()} projects={active} mayArchive={(projectId) => archiveAll !== null && allows(projectId, 'workspace.archive')} onArchive={(rows) => { const [only, ...others] = rows; if (only && !others.length) void archive?.(only.key); else void archiveAll?.(rows); }} /> : null
      : <>
        {filters}
        {page}
        <SidebarFooter>
          {deployment ? <SourcePill deployment={deployment} onOpenSettings={onOpenSettings} /> : null}
          <SidebarUserFooter
            name={userName}
            avatar={<span className="flex size-5 items-center justify-center rounded-full bg-muted-foreground text-[10px] font-semibold text-background">{userName.slice(0, 1).toUpperCase()}</span>}
            menu={<>
              <MenuItem index={0} icon={SettingsGlyph} label="Settings" onSelect={() => onOpenSettings?.()} />
            </>}
          />
        </SidebarFooter>
      </>}
  </Sidebar>;
}
