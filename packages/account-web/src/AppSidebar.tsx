import type { DeploymentStatusView } from '@gitspace/protocol';
import type { CloudProjectOperation, CloudWorkspaceDefinition, RemoteBranchState } from '@gitspace/protocol/project-authority';
import { disbandStack, leaveStack, stackBelow, stackSiblingOrder, type RestackItem, type StackMove, type StackRestack, type WorkspaceGoalSummary } from '@gitspace/protocol-workspace';
import type { IconComponentProps } from '@gitspace/ui';
import {
  DropdownContent,
  DropdownMenu,
  DropdownTrigger,
  MenuItem,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupActions,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuActions,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarUserFooter,
  ThinkingIndicator,
  Tooltip,
  useSidebar,
  DropdownLabel,
  DropdownSeparator,
  type IconComponent,
} from '@gitspace/ui';
import { Archive, ArrowDown, ArrowUp, BarChart07, Check, ChevronRight, DotsHorizontal, Edit03, FolderClosed, FolderPlus, GitBranch01, Globe02, Hourglass03, LayersThree01, Link03, Lock01, LogOut04, Maximize01, Minimize01, Plus, RefreshCcw01, Rocket02, SearchMd, Server01, Settings01, Square, Star01, Trash01, Users01, Zap, Activity } from '@untitledui/icons';
import { AnimatePresence, motion } from 'framer-motion';
import { createContext, Fragment, useContext, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { glyph } from './glyph.js';
import { converging, latestLaunchProgress, launchPhaseLabel, machineConvergence, RELEASE_TARGETS, runningLabel, workspaceRelease, type LaunchTrack } from './release.js';
import { PRODUCT_ROUTE_LABELS, type AppView, type ProductRoute, type SettingsPageId } from './routes.js';
import { operationActive } from './OperationProgress.js';
import { PHASE_LABEL, PHASES, STATUS_COLOR, StatusDot, workspaceStatusColor, workspaceStatusLabel, WorkspaceStatusDot, type AgentScopeView, type ProjectAgentView, type ProjectLifecycleView, type WorkspaceCreationState, type WorkspaceView } from './GitSpaceShell.js';
import { StripVolume } from './chatter/ChatterVolume.js';
import { CHATTER_PROJECT_STRIP } from '@gitspace/protocol/chatter-contract';
import { blocks, lit, relation, stackRoot, type Lit, type Relation } from './sidebar/graph.js';
import { ACCENT, DOWNSTREAM_TONE, GroupHeading, HeadTag, LabelText, PhaseTag, PrChips, StackCaption, StackFold, StackMarker, StackPile, UPSTREAM_TONE } from './sidebar/parts.js';
import type { ProjectGraph } from './sidebar/project-graph.js';
import { baseResetPosition, stackPosition } from './sidebar/StackChain.js';
import { headRefusal, phaseRefusal, pickRefusal, type PickKind } from './sidebar/stack-rules.js';
import { StackToasts, useStackToast, type StackToastApi } from './sidebar/stack-toast.js';
import { usePaneActive } from './pane.js';
import { FilterBar, ProjectFilter } from './sidebar/FilterBar.js';
import { agentLine, listEntries, matches, readCollapsedGroups, readCollapsedStacks, relationsOf, restackItems, rowItem, runsOf, STATE_COLOR, storeCollapsedGroups, storeCollapsedStacks, type RowItem, type SidebarFilter, type SidebarGroupBy } from './sidebar/rows.js';
import { HandleChips, useHandle } from './handle.js';
import { useMachineRefusals } from './machine-refusals.js';
import { ProjectPermissionContext } from './project-permission.js';
import { typing } from './board/beside.js';
import { BoardColumns } from './board/BoardColumns.js';
import { BoardHeader, BoardRailButton, InboxBoardRailButton, useViewportWidth } from './board/BoardView.js';
import { InboxSourcesContext } from './inbox/index.js';
import { BOARD_SNAP, CLOSE_BESIDE_SLOP, SidebarEdge } from './board/Edge.js';
import { closeBeside, foldBoard, openBeside, openBoard, readBoardLocation, readGroupBy, readPicked, setBoard, storeGroupBy, storePicked, type BoardState } from './board/location.js';
import { useWaits } from './board/waits-context.js';
import { NothingWaits, WaitsList } from './board/WaitsList.js';
import { usePersonalStars } from './personal-stars.js';
export type PhasePermissionRefusal = (projectId: string, projectName: string, phase: WorkspaceView['phase']) => string | null;
export const PhasePermissionContext = createContext<PhasePermissionRefusal>(() => null);
import { RECENT_LIMIT_OPTIONS, useRecentSessions, visibleRecentSessions, type RecentLimit } from './recent-sessions.js';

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

const SpaceSummaryContext = createContext<SidebarSpaceSummary | undefined>(undefined);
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
const DisbandGlyph = glyph(LayersThree01);
const CollapseGlyph = glyph(Minimize01);
const ExpandGlyph = glyph(Maximize01);

/** Icon slots take component types, so keep this type stable while context updates the accepted status. */
function SpaceStatusGlyph({ className, size, strokeWidth }: IconComponentProps) {
  const summary = useContext(SpaceSummaryContext);
  const freshness = summary?.freshness ?? (summary?.status ? 'fresh' : 'unknown');
  return <span className={`inline-flex items-center justify-center ${className ?? ''}`} style={{ width: size, height: size }} data-freshness={freshness}>
    {summary?.closedAt ? <ArchiveGlyph size={size} strokeWidth={strokeWidth} /> : summary ? <WorkspaceStatusDot space={summary} /> : <StatusDot color="dim" />}
  </span>;
}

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

function SpaceMenu({ space, projectId, kind, summary, deployment, onReleaseMachines, releasePendingSpaceId, onArchive, onRestore, onDelete, onRename, onInspect, onNewWorkspace, onOpenProjectSettings, onOpenAutomations, starred, onToggleStar, phase, stack = [], triggerClassName }: { space: Pick<AgentScopeView, 'id' | 'name'>; projectId: string; kind: AgentScopeView['kind']; summary?: SidebarSpaceSummary; onRename?: () => void; onInspect?: () => void; onNewWorkspace?: () => void; onOpenProjectSettings?: () => void; onOpenAutomations?: () => void; starred?: boolean; onToggleStar?: () => void; phase?: PhaseSection; stack?: readonly StackAction[]; triggerClassName?: string } & Pick<AppSidebarProps, 'deployment' | 'onReleaseMachines' | 'releasePendingSpaceId' | 'onArchive' | 'onRestore' | 'onDelete'>) {
  const releaseRefusal = useMachineRefusals()(space.id).change;
  const allows = useContext(ProjectPermissionContext);
  const archived = !!summary?.closedAt;
  const held = !archived && summary?.holder.kind === 'held';
  const launchable = (held || (!archived && summary?.holder.kind === 'cloud')) && deployment?.isGitSpaceProject === true;
  const canRelease = !archived && !summary?.creation && !!onReleaseMachines;
  const canRestore = kind === 'workspace' && archived && !!onRestore && allows(projectId, 'workspace.archive');
  const canArchive = kind === 'workspace' && !archived && !summary?.creation && !!onArchive && allows(projectId, 'workspace.archive');
  const canDelete = kind === 'workspace' && !!onDelete && allows(projectId, 'workspace.delete');
  const canRename = kind === 'workspace' && !summary?.creation && !!onRename;
  const canStar = kind === 'workspace' && !archived && !!onToggleStar;
  const phased = kind === 'workspace' && !archived && phase !== undefined;
  const stacking = kind === 'workspace' && !archived && stack.length > 0;
  const tail = canRelease || canRestore || canArchive || canDelete || launchable || (kind === 'project' && !!deployment?.isGitSpaceProject);
  if (!onInspect && !onNewWorkspace && !onOpenProjectSettings && !onOpenAutomations && !canStar && !canRelease && !canRestore && !canArchive && !canDelete && !canRename && !launchable && !phased && !stacking) return null;
  const launching = deployment?.launch?.status === 'running';
  let index = 0;
  const head = (onInspect ? 1 : 0) + (onNewWorkspace ? 1 : 0) + (onOpenProjectSettings ? 1 : 0) + (onOpenAutomations ? 1 : 0) + (canStar ? 1 : 0) + (canRename ? 1 : 0);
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

/**
 * A folded project keeps its actions cluster on screen so the expand chevron
 * stays as the reopen cue (as the kit's group headers do); its other actions
 * still wait for hover. With the sub-tree folded, the row is the whole item.
 */
const FOLDED_ACTION_REVEAL = 'opacity-0 group-hover/menu-item:opacity-100 group-focus-within/menu-item:opacity-100 data-[popup-open]:opacity-100';

/** Left inset of a first-level row and of a row in a stack; the x of each tree guide line. */
const INSET = { first: 14, stacked: 30 };
const FIRST_GUIDES: readonly number[] = [7];
const STACK_GUIDES: readonly number[] = [7, 21];
const ROW = 'relative flex w-full min-w-0 select-none flex-col gap-0.5 rounded-[10px] py-[5px] text-left outline-none transition-[opacity,background-color] duration-150 focus-visible:ring-2 focus-visible:ring-[#6B97FF]/50';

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

/** Where stacking `source` onto `onto` (or `top`, the top level) would put it: after which entry and at which level,
 * read from the list the change would draw under the same filter and grouping; null when it is already there. */
function landing(items: readonly RowItem[], source: RowItem, onto: string, filter: SidebarFilter, groupBy: SidebarGroupBy, collapsed: ReadonlySet<string>): { after: string | null; stacked: boolean } | null {
  if ((source.stackedOn ?? 'top') === onto) return null;
  const preview = listEntries(items.map((item) => item.id === source.id ? { ...item, stackedOn: onto === 'top' ? null : onto } : item), filter, groupBy, collapsed);
  const index = preview.findIndex((entry) => entry.key === source.id);
  const at = preview[index];
  return at?.kind === 'row' ? { after: preview[index - 1]?.key ?? null, stacked: at.stacked } : null;
}

/** The list choosing for one workspace: what it stacks on (applied on a pick), its waits-on or related set (`draft`,
 * applied by Done), or, for a head leaving its stack (`head`), who heads it next (applied on a pick). */
type Mode = { kind: PickKind | 'head'; projectId: string; id: string; draft: readonly string[] };
/** A row while choosing: the source, a choice (its ring filled once chosen), or refused, with why. */
type Target = { role: 'source' } | { role: 'choice'; chosen: boolean } | { role: 'refused'; why: string };
/** The list's picker, shared by every project's rows. `hover` is the choice under the pointer (a workspace, or `top`
 * for the project row while stacking). */
interface Picker {
  mode: Mode | null;
  hover: string | null;
  setHover(id: string | null): void;
  dragging: string | null;
  setDragging(id: string | null): void;
  start(item: RowItem, kind: PickKind | 'head'): void;
  /** A click (or a drop) on a row, or `top` on the project row. A stack applies; a waits-on or related toggles the draft. */
  pick(id: string): void;
  leave(): void;
}
/** Writes a workspace's relations, reports the change with Undo or the refusal. */
type EditRelations = (item: RowItem, after: WorkspaceView['relations'], text: string) => void;
/** Moves a workspace's phase, reports the move with Undo or the refusal. */
type MovePhase = (item: RowItem, phase: WorkspaceView['phase']) => void;
/** Hands a head's stack to `newHead`, or disbands it (null); reports the change with Undo or the refusal. */
type ChangeStack = (head: RowItem, newHead: RowItem | null) => void;
/** This browser's collapsed stacks, as `<projectId>/<headId>`; how one collapses or expands; and how a pile's chip opens
 * its workspace, leaving its stack collapsed. */
interface StackFolds { folded: ReadonlySet<string>; fold(projectId: string, headId: string, folded: boolean): void; openFromPile(item: RowItem): void }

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
 * A workspace row: the status dot and name (a stacked row's "↳ on X" after it, a stack's head tagged), then the phase
 * pips, pull request, how its branch stands against its parent, the planning labels and its agent's last message. A
 * focused workspace lights what it sits on or waits on (violet edge) and what sits on it or waits on it (teal edge);
 * unrelated rows recede. Its actions sit centred on the row's two lines. While `renaming`, the name is a field and the
 * row selects nothing; double-clicking the name starts it. While choosing (`target`), only its second line and right
 * edge change: the source says what the change would make of it, a refused row says why, a choice shows its ring.
 */
function WorkspaceRow({ item, kin, selected, inset, guides, caption, meta, override, flags, dimmed, title, target, actions, volume, fold, renaming, onStartRename, onHover, onClick, drag, shortcutSection }: {
  item: RowItem; kin: Relation; selected: boolean; inset: number; guides: readonly number[]; caption: ReactNode; meta: ReactNode; override: ReactNode; flags: ReactNode; dimmed: boolean; title: string;
  target: Target | null; actions: ReactNode; renaming?: { onDone(name: string | null): void }; onStartRename?(): void; onHover(id: string | null): void; onClick(): void;
  drag?: { draggable: boolean; start(): void; drop(): void; end(): void };
  shortcutSection?: 'starred' | 'recent';
  /** The Chatter volume indicator, under the status dot on the second line; outside the row's button, which it would
   * otherwise nest in. */
  volume?: ReactNode;
  /** A head's stack fold (`StackFold`), left of the status dot; outside the row's button too. */
  fold?: ReactNode;
}) {
  const { summary } = item;
  // Chips only where the account gives the handle (not in pickers and previews outside it).
  const handle = useHandle();
  const handled = handle !== null;
  // An agent's wait addressed to others (carried Q7): the row says whom, before its preview.
  const waitingOn = handle && item.waitingOn && !summary?.closedAt ? `Waiting on ${item.waitingOn.length ? new Intl.ListFormat('en', { type: 'conjunction' }).format(item.waitingOn.map((id) => handle.nameOf(id))) : 'a Lead'}` : null;
  const second = agentLine(summary);
  const tone = kin === 'upstream' ? UPSTREAM_TONE : kin === 'downstream' ? DOWNSTREAM_TONE : null;
  const released = summary?.holder.kind === 'released';
  const freshness = summary?.freshness ?? (summary?.status ? 'fresh' : 'unknown');
  const source = target?.role === 'source';
  const className = `${ROW} ${target ? 'pr-8' : 'pr-2 group-hover/menu-sub-item:pr-8 [@media(hover:none)]:pr-9'} ${target ? target.role === 'refused' ? 'opacity-45' : 'cursor-pointer hover:bg-hover' : `${selected ? 'bg-active' : 'hover:bg-hover'} ${kin === 'unrelated' || dimmed ? 'opacity-40' : ''}`}`;
  const style = { paddingLeft: inset, ...(source ? { background: `color-mix(in oklab, ${ACCENT} 12%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${ACCENT} 45%, transparent)` } : {}) };
  const body = <>
    {guides.map(x => <span key={x} aria-hidden className="pointer-events-none absolute inset-y-0 w-px bg-border" style={{ left: x }} />)}
    {tone ? <>
      <span aria-hidden className="pointer-events-none absolute inset-y-0 right-0 rounded-[10px]" style={{ left: Math.max(inset - 6, 0), background: `linear-gradient(90deg, color-mix(in oklab, ${tone} 16%, transparent), transparent 75%)` }} />
      <span aria-hidden className="pointer-events-none absolute inset-y-1 w-0.5 rounded-full" style={{ left: Math.max(inset - 6, 1), background: tone, boxShadow: `0 0 8px color-mix(in oklab, ${tone} 60%, transparent)` }} />
    </> : null}
    <span className="relative flex min-w-0 items-center gap-1.5">
      <span className="inline-flex size-4 shrink-0 items-center justify-center" data-freshness={freshness}>{summary?.closedAt ? <ArchiveGlyph size={14} strokeWidth={1.5} /> : summary ? <WorkspaceStatusDot space={summary} /> : <StatusDot color="dim" />}</span>
      {renaming ? <RenameInline name={item.name} onDone={renaming.onDone} />
        : <span onDoubleClick={onStartRename && !target ? (event) => { event.preventDefault(); onStartRename(); } : undefined} className={`min-w-0 truncate text-body ${released ? 'text-muted-foreground' : item.state === 'needs-you' || (selected && !target) || source ? 'font-medium text-foreground' : 'text-foreground/90'}`}>{item.name}</span>}
      {renaming ? null : caption}
      {renaming || target || !handled || summary?.closedAt ? null : <span className="ml-auto flex shrink-0 items-center"><HandleChips holders={item.handleHolders} /></span>}
      {flags}
    </span>
    {/* The second line is as tall as a pull request chip, its tallest part, whatever it holds: a preview never changes the
        row's height. It is clipped, so nothing on it runs under the row's actions. */}
    <span className="relative flex min-h-[18px] min-w-0 items-center gap-1.5 overflow-hidden pl-[22px] text-[11px] text-muted-foreground">
      {override ?? <>{meta}{waitingOn ? <span data-waiting-on="" className="shrink-0 text-foreground/80">{waitingOn}</span> : null}{second ? <span data-workspace-preview="" className="min-w-0 flex-1 truncate text-muted-foreground/90">{second}</span> : null}</>}
    </span>
    {target?.role === 'choice' ? <Ring chosen={target.chosen} /> : null}
  </>;
  return <SidebarMenuSubItem data-workspace={shortcutSection ? undefined : item.id} data-workspace-shortcut={shortcutSection ? item.id : undefined} data-shortcut-section={shortcutSection} data-relation={kin}>
    {renaming ? <div className={className} style={style}>{body}</div>
      : <button type="button" aria-current={selected && !target ? 'page' : undefined} title={title} aria-description={summary?.detail ?? undefined} data-pick={target?.role}
        draggable={drag?.draggable} onDragStart={drag ? (event) => { event.dataTransfer.setData('text/plain', item.id); drag.start(); } : undefined}
        onDragOver={drag ? (event) => event.preventDefault() : undefined} onDrop={drag ? (event) => { event.preventDefault(); drag.drop(); } : undefined} onDragEnd={drag?.end}
        onMouseEnter={() => onHover(item.id)} onMouseLeave={() => onHover(null)} onFocus={() => onHover(item.id)} onBlur={() => onHover(null)} onClick={onClick}
        className={className} style={style}>{body}</button>}
    {renaming || target ? null : volume}
    {renaming || target ? null : fold}
    {renaming || target ? null : <SidebarMenuActions showOnHover className="top-1/2 -translate-y-1/2 rounded-md bg-gradient-to-l from-background via-background/95 to-transparent pl-4 pr-0.5 [@media(hover:none)]:bg-none">{actions}</SidebarMenuActions>}
  </SidebarMenuSubItem>;
}

/** The source as it would sit after the stack being previewed: faint, at its new level, saying what it would be on. */
function Ghost({ source, parent, carried, stacked }: { source: RowItem; parent: RowItem | undefined; carried: number; stacked: boolean }) {
  return <motion.li initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.14 }} className="relative list-none overflow-hidden" aria-hidden data-landing={source.id}>
    {(stacked ? STACK_GUIDES : FIRST_GUIDES).map(x => <span key={x} className="pointer-events-none absolute inset-y-0 w-px bg-border" style={{ left: x }} />)}
    <div className="relative my-0.5 flex min-h-[38px] items-center gap-1.5 rounded-[10px] border border-dashed pr-2" style={{ marginLeft: (stacked ? INSET.stacked : INSET.first) - 6, paddingLeft: 5, borderColor: `color-mix(in oklab, ${ACCENT} 60%, transparent)`, background: `color-mix(in oklab, ${ACCENT} 6%, transparent)` }}>
      <span className="inline-flex size-4 items-center justify-center opacity-60"><StatusDot color={STATE_COLOR[source.state]} /></span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-body" style={{ color: ACCENT }}>{source.name}</span>
        <span className="truncate text-[11px] text-muted-foreground">{parent ? `↳ on ${parent.name}` : 'top level'}{carried ? ` · +${carried} stacked on it` : ''}</span>
      </span>
    </div>
  </motion.li>;
}

/** Orange and green counts after a project's name: how many of its workspaces need you and how many run. Inline in the
 * row's button, which leaves room for the row's actions, so the actions never cover them. */
function StateCounts({ items }: { items: readonly RowItem[] }) {
  const needs = items.filter(item => item.state === 'needs-you').length;
  const running = items.filter(item => item.state === 'running').length;
  if (!needs && !running) return null;
  return <span className="ml-1.5 inline-flex shrink-0 items-center gap-1.5 text-[11px] font-normal tabular-nums" title={[needs ? `${needs} need you` : null, running ? `${running} last reported working` : null].filter(Boolean).join(' · ')}>
    {needs ? <span className="inline-flex items-center gap-1"><span className="size-1.5 rounded-full" style={{ background: STATUS_COLOR.orange }} />{needs}</span> : null}
    {running ? <span className="inline-flex items-center gap-1 text-muted-foreground"><span className="size-1.5 rounded-full" style={{ background: STATUS_COLOR.green }} />{running}</span> : null}
  </span>;
}

interface ProjectRowsProps extends Pick<AppSidebarProps, 'selected' | 'deployment' | 'onSelectProject' | 'onSelectWorkspace' | 'onReleaseMachines' | 'releasePendingSpaceId' | 'onArchive' | 'onRestore' | 'onDelete' | 'onRename' | 'onNewWorkspace' | 'onOpenProjectSettings' | 'onOpenProjectAutomations'> {
  project: SidebarProject;
  /** Archived or being deleted: the row is dimmed and offers no new workspace. */
  archived: boolean;
  collapsed: boolean;
  onCollapse(projectId: string, collapsed: boolean): void;
  filter: SidebarFilter;
  groupBy: SidebarGroupBy;
  /** The grouping's folded groups: the board's columns by group, each project's headings as `<projectId>/<group>`;
   * and how one folds or opens. */
  collapsedGroups: ReadonlySet<string>;
  onToggleGroup(group: string): void;
  hovered: string | null;
  onHover(id: string | null): void;
  picker: Picker;
  edit: EditRelations | null;
  move: MovePhase | null;
  change: ChangeStack | null;
  folds: StackFolds;
}

function ProjectRows({ project, archived: projectArchived, collapsed, onCollapse, selected, deployment, onSelectProject, onSelectWorkspace, onReleaseMachines, releasePendingSpaceId, onArchive, onRestore, onDelete, onRename, onNewWorkspace, onOpenProjectSettings, onOpenProjectAutomations, filter, groupBy, collapsedGroups, onToggleGroup, hovered, onHover, picker, edit, move, change, folds }: ProjectRowsProps) {
  const { base, workspaces, graph } = project;
  const [showArchived, setShowArchived] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const viewer = useHandle();
  const { active: starsEnabled, starredIds, toggleStar } = usePersonalStars();
  const phasePermissionRefusal = useContext(PhasePermissionContext);
  const items = workspaces.filter((workspace) => !workspace.closedAt).map((workspace) => rowItem(workspace, graph, viewer, starredIds));
  const archived = workspaces.filter((workspace) => !!workspace.closedAt).map((workspace) => rowItem(workspace, undefined, viewer, starredIds));
  const baseSelected = selected?.workspaceId === null && selected.projectId === project.id;
  const selectedId = selected?.projectId === project.id ? selected.workspaceId : null;
  // A folded project still shows its selected workspace, without rewriting the stored preference.
  const open = !collapsed || (selected?.projectId === project.id && selected.workspaceId !== null);
  const baseSummary = project.baseSummary ?? base;
  const baseReleased = baseSummary && !baseSummary.closedAt && baseSummary.holder.kind === 'released';
  const createWorkspace = onNewWorkspace && !projectArchived ? () => onNewWorkspace(project.id) : undefined;
  const byId = new Map(items.map((item) => [item.id, item]));
  const mode = picker.mode?.projectId === project.id ? picker.mode : null;
  const source = mode ? byId.get(mode.id) : undefined;
  const stacking = mode?.kind === 'stack' ? mode : null;
  const leaving = mode?.kind === 'head' ? mode : null;
  // Every workspace of the project, archived ones included, as Leave and Disband compute their moves.
  const restack = restackItems(project);
  // Leaving, the member archiving would promote: the first of the head's open direct members in sibling order.
  const nextInLine = leaving ? items.filter((item) => item.stackedOn === leaving.id).toSorted(stackSiblingOrder)[0]?.id ?? null : null;
  /** What `newHead` heading the leaving head's stack moves: "heads the stack · Ledger moves onto it". */
  const leavePreview = (newHead: string): string => {
    const onto = leaving ? leaveStack(restack, leaving.id, newHead).slice(1).map((move) => byId.get(move.workspaceId)?.name ?? move.workspaceId) : [];
    return `heads the stack${onto.length ? ` · ${new Intl.ListFormat('en', { type: 'conjunction' }).format(onto)} ${onto.length === 1 ? 'moves' : 'move'} onto it` : ''}`;
  };
  // A focus with nothing related lights nothing, rather than fading every other row; choosing lights nothing. Hovering
  // a related row fades this project's unrelated rows; the selected workspace only tints its relations, so working
  // inside a stack fades nothing. Other projects never fade: `lit` finds no focus among their rows.
  const hoverLight = picker.mode ? null : lit(items, hovered);
  const focus = [hoverLight, picker.mode ? null : lit(items, selectedId)].find((light): light is Lit => light !== null && light.upstream.size + light.downstream.size > 0) ?? null;
  const fades = focus !== null && focus === hoverLight;
  const target = (item: RowItem, archivedRow: boolean): Target | null => {
    if (!picker.mode) return null;
    if (!mode || !source) return { role: 'refused', why: 'in another project' };
    if (item.id === mode.id) return { role: 'source' };
    if (archivedRow) return { role: 'refused', why: 'archived' };
    const why = mode.kind === 'head' ? headRefusal(restack, source, item.id) : pickRefusal(items, mode.kind, source, item);
    return why ? { role: 'refused', why } : { role: 'choice', chosen: mode.draft.includes(item.id) };
  };
  const sourceLine = (): ReactNode => {
    if (!mode) return null;
    const into = byId.get(picker.hover ?? '');
    const named = mode.draft.map((id) => byId.get(id)?.name ?? id).join(', ');
    const text = mode.kind === 'stack' ? picker.hover === 'top' ? 'to the top level' : into ? `on ${into.name}` : 'choosing where it stacks…'
      : mode.kind === 'head' ? into ? `to the top level, open · ${into.name} heads the stack` : 'choosing who heads its stack next…'
      : mode.kind === 'waits' ? `waits on ${named || 'nothing'}` : `related to ${named || 'nothing'}`;
    return <span className="truncate" style={{ color: ACCENT }}>{text}</span>;
  };
  const row = (item: RowItem, stacked: boolean, dimmed: boolean, archivedRow: boolean) => {
    const summary = item.summary;
    const choosing = target(item, archivedRow);
    const parentWorkspace = item.stackedOn ? workspaces.find((workspace) => workspace.id === item.stackedOn) : undefined;
    const position = parentWorkspace ? stackPosition(item.position, parentWorkspace) : baseResetPosition(item.position);
    const head = !archivedRow && !(item.stackedOn && byId.has(item.stackedOn)) && items.some((other) => other.stackedOn === item.id);
    const released = summary?.holder.kind === 'released' && !summary.closedAt;
    const startRename = onRename && !summary?.creation ? () => setRenaming(item.id) : undefined;
    const renamed = renaming === item.id && onRename ? { onDone: (name: string | null) => { setRenaming(null); if (name !== null && name !== item.name) void onRename(item.id, name); } } : undefined;
    const editable = !archivedRow && item.known;
    const restackOnto = item.stackedOn && item.position?.parentMerged === 'merged' ? item.position.baseBranch : null;
    const stack: StackAction[] = edit && editable ? [
      { key: 'stack', label: 'Stack on…', icon: StackGlyph, act: () => picker.start(item, 'stack') },
      ...(item.stackedOn ? [{ key: 'unstack', label: 'Remove from stack', icon: UnstackGlyph, act: () => edit(item, { ...relationsOf(item), stackedOn: null }, `${item.name} back at the top level`) }] : []),
      ...(restackOnto ? [{ key: 'restack', label: `Restack onto ${restackOnto}`, icon: ReopenGlyph, act: () => edit(item, { ...relationsOf(item), stackedOn: null }, `${item.name} is measured against ${restackOnto} now; its branch is untouched`) }] : []),
      { key: 'waits', label: 'Waits on…', icon: WaitsGlyph, act: () => picker.start(item, 'waits') },
      { key: 'related', label: 'Related to…', icon: RelatedGlyph, act: () => picker.start(item, 'related') },
    ] : [];
    // A head also hands its stack on, disbands it, and collapses it to a pile.
    const folded = folds.folded.has(`${project.id}/${item.id}`);
    const foldTo = (fold: boolean) => folds.fold(project.id, item.id, fold);
    if (head && change && editable) stack.push({ key: 'leave', label: 'Leave the stack…', icon: LeaveGlyph, act: () => picker.start(item, 'head') }, { key: 'disband', label: 'Disband the stack', icon: DisbandGlyph, act: () => change(item, null) });
    if (head) stack.push({ key: 'fold', label: folded ? 'Expand the stack' : 'Collapse the stack', icon: folded ? ExpandGlyph : CollapseGlyph, act: () => foldTo(!folded) });
    const phase: PhaseSection | undefined = move && editable ? { current: item.phase, refusal: (next) => phasePermissionRefusal(project.id, project.name, next) ?? phaseRefusal(items, item, next), onSet: (next) => move(item, next) } : undefined;
    const waits = item.dependsOn.flatMap((id) => byId.get(id)?.name ?? []);
    const blocked = blocks(items, item.id).flatMap((id) => byId.get(id)?.name ?? []);
    const title = choosing?.role === 'refused' ? choosing.why : [
      `${item.branch} · ${summary ? summaryLabel(summary) : 'Status unknown'}${released ? ' · released' : ''}`,
      parentWorkspace ? `on ${parentWorkspace.name}${position?.short ? ` · ${position.short}` : ''}` : null,
      !parentWorkspace && position ? `${position.short}: ${position.text}. To move it: ${position.command}` : null,
    ].filter(Boolean).join(' · ');
    const kin = relation(focus, item.id);
    return <WorkspaceRow key={item.id} item={item} kin={kin === 'unrelated' && !fades ? 'none' : kin} selected={selectedId === item.id} inset={stacked ? INSET.stacked : INSET.first} guides={archivedRow ? [] : stacked ? STACK_GUIDES : FIRST_GUIDES} dimmed={dimmed} title={title} target={choosing}
      onHover={(id) => { onHover(id); if (mode) picker.setHover(id && choosing?.role === 'choice' ? id : null); }}
      onClick={() => { if (!picker.mode) onSelectWorkspace(item.workspace); else if (mode) picker.pick(item.id); }}
      caption={<>{parentWorkspace ? <StackCaption parent={parentWorkspace.name} position={position} /> : null}{head ? <HeadTag /> : null}{item.id === nextInLine ? <span className="ml-1 shrink-0 text-[10.5px] font-medium" style={{ color: ACCENT }}>next in line</span> : null}</>}
      meta={archivedRow ? <PhaseTag phase={item.phase} /> : <><PhaseTag phase={item.phase} /><PrChips pulls={graph?.pullRequests?.[item.id] ?? []} /><StackMarker position={position} ahead={item.aheadOfParent} /><LabelText waits={waits} blocks={blocked} /></>}
      override={choosing?.role === 'source' ? sourceLine() : choosing?.role === 'refused' ? <><Lock01 width={11} height={11} className="shrink-0" /><span className="truncate">{choosing.why}</span></>
        : choosing?.role === 'choice' && leaving && picker.hover === item.id ? <span className="truncate" style={{ color: ACCENT }}>{leavePreview(item.id)}</span> : null}
      fold={head && !archivedRow ? <StackFold name={item.name} open={!folded} onToggle={() => foldTo(!folded)} /> : null}
      renaming={renamed} onStartRename={startRename}
      volume={archivedRow ? null : <StripVolume projectId={project.id} strip={item.id} name={item.name} phase={item.phase} className="absolute bottom-[6px] z-10 flex" style={{ left: stacked ? INSET.stacked : INSET.first }} />}
      drag={edit && editable ? { draggable: !picker.mode && renaming !== item.id, start: () => { picker.setDragging(item.id); picker.start(item, 'stack'); }, drop: () => { if (picker.dragging) picker.pick(item.id); picker.setDragging(null); }, end: () => { picker.setDragging(null); if (picker.dragging) picker.leave(); } } : undefined}
      flags={<>{item.starred ? <Star01 width={11} height={11} strokeWidth={2} className="shrink-0 fill-amber-400 text-amber-500" aria-label="Starred" /> : null}{item.workspace.definition?.remote?.behind ? <BehindOriginGlyph branch={item.branch} /> : null}{launchedFrom(deployment, item.id) ? <LaunchedGlyph /> : null}{released ? <span className="ml-1 shrink-0 text-caption text-muted-foreground/70">· released</span> : null}</>}
      actions={<SpaceMenu space={item.workspace} projectId={project.id} kind="workspace" summary={summary} deployment={deployment} onReleaseMachines={onReleaseMachines} releasePendingSpaceId={releasePendingSpaceId} onArchive={onArchive} onRestore={onRestore} onDelete={onDelete} onRename={startRename} starred={item.starred} onToggleStar={starsEnabled && !archivedRow ? () => toggleStar(item.id) : undefined} phase={phase} stack={stack} />} />;
  };
  // A heading folds in its own project only: the same group in another project stays as it is.
  const projectFolded = new Set([...collapsedGroups].flatMap((key) => key.startsWith(`${project.id}/`) ? [key.slice(project.id.length + 1)] : []));
  // While choosing, every stack shows its rows: a choice is never inside a pile.
  const foldedStacks = new Set(picker.mode ? [] : [...folds.folded].flatMap((key) => key.startsWith(`${project.id}/`) ? [key.slice(project.id.length + 1)] : []));
  const entries = listEntries(items, filter, groupBy, projectFolded, foldedStacks);
  const spot = stacking && source && picker.hover ? landing(items, source, picker.hover, filter, groupBy, projectFolded) : null;
  const ghost = spot && source ? <Ghost key={`ghost-${picker.hover}`} source={source} parent={byId.get(picker.hover ?? '')} carried={stackBelow(items, source.id).length} stacked={spot.stacked} /> : null;
  return <SidebarMenuItem>
    <SidebarMenuButton className={`[@media(hover:none)]:!pr-9 ${projectArchived ? 'opacity-60' : ''}`} aria-description={project.error ?? undefined}
      title={stacking ? 'Move to the top level' : [project.name, project.error].filter(Boolean).join(' · ')}
      onClick={() => { if (stacking) picker.pick('top'); else onCollapse(project.id, open); }}
      onMouseEnter={() => { if (stacking) picker.setHover('top'); }} onMouseLeave={() => { if (stacking) picker.setHover(null); }}
      onDragOver={(event) => { if (stacking) event.preventDefault(); }} onDrop={(event) => { if (!stacking || !picker.dragging) return; event.preventDefault(); picker.pick('top'); picker.setDragging(null); }}>
      <ChevronRight width={14} height={14} strokeWidth={1.75} className={`shrink-0 text-muted-foreground transition-[rotate] duration-80 ${open ? 'rotate-90' : ''}`} />
      <span data-project-name="" className="min-w-0 truncate font-semibold">{project.name}</span>
      {stacking ? <span className="ml-1.5 text-[11px] font-normal" style={{ color: ACCENT }}>top level</span> : <StateCounts items={items} />}
      {project.operations?.length ? <ProjectOperationsGlyph operations={project.operations} /> : null}{project.remote?.behind ? <BehindOriginGlyph branch={base?.branch ?? null} /> : null}
    </SidebarMenuButton>
    {/* Without hover only the menu stays, so the name keeps its room: the row itself folds, and the menu has New workspace. */}
    <SidebarMenuActions showOnHover={open} className="rounded-md bg-gradient-to-l from-background via-background/95 to-transparent pl-3 [@media(hover:none)]:bg-none">
      <SidebarMenuAction className="[@media(hover:none)]:hidden" aria-label={`${open ? 'Collapse' : 'Expand'} ${project.name}`} aria-expanded={open} onClick={() => onCollapse(project.id, open)}><ChevronRight width={16} height={16} strokeWidth={1.5} className={open ? 'rotate-90 transition-[rotate] duration-80' : 'transition-[rotate] duration-80'} /></SidebarMenuAction>
      {createWorkspace ? <Tooltip content="New workspace" side="top"><SidebarMenuAction className={`[@media(hover:none)]:hidden ${open ? '' : FOLDED_ACTION_REVEAL}`} aria-label={`New workspace in ${project.name}`} onClick={createWorkspace}><Plus width={16} height={16} strokeWidth={1.5} /></SidebarMenuAction></Tooltip> : null}
      <SpaceMenu space={base ?? project} projectId={project.id} kind="project" summary={baseSummary} deployment={deployment} onReleaseMachines={onReleaseMachines} releasePendingSpaceId={releasePendingSpaceId} onArchive={onArchive} onRestore={onRestore} onInspect={onSelectProject ? () => onSelectProject(project.id) : undefined} onNewWorkspace={createWorkspace} onOpenProjectSettings={onOpenProjectSettings ? () => onOpenProjectSettings(project.id) : undefined} onOpenAutomations={onOpenProjectAutomations ? () => onOpenProjectAutomations(project.id) : undefined} triggerClassName={open ? undefined : FOLDED_ACTION_REVEAL} />
    </SidebarMenuActions>
    <SidebarMenuSub open={open} className="ml-0 gap-0 border-l-0 pl-1">
      {/* Dedicated selectable Project agent row with its own hover/active bubble and chatter indicator. */}
      <SidebarMenuSubItem className="relative">
        <button
          type="button"
          aria-current={baseSelected && !picker.mode ? 'page' : undefined}
          title={[baseSummary ? `${project.name} · project agent · ${summaryLabel(baseSummary)}${baseReleased ? ' · released' : ''}` : `${project.name} · project agent`, project.error].filter(Boolean).join(' · ')}
          onClick={() => { if (!picker.mode) onSelectProject?.(project.id); else if (stacking) picker.pick('top'); }}
          className={`flex min-h-8 w-full items-center gap-2 rounded-[10px] py-1 pl-3 pr-8 text-left transition-colors duration-100 ${baseSelected && !picker.mode ? 'bg-active font-medium text-foreground' : 'text-foreground/90 hover:bg-hover'} ${projectArchived ? 'opacity-60' : baseReleased ? 'text-muted-foreground' : ''}`}
        >
          <span className="inline-flex size-4 shrink-0 items-center justify-center">
            {baseSummary ? <WorkspaceStatusDot space={baseSummary} /> : <StatusDot color="dim" />}
          </span>
          <span className="min-w-0 flex-1 truncate text-body">Project agent</span>
          {baseReleased ? <span className="shrink-0 text-caption text-muted-foreground/70">released</span> : null}
        </button>
        {projectArchived ? null : <span className="absolute right-2 top-1/2 -translate-y-1/2"><StripVolume projectId={project.id} strip={CHATTER_PROJECT_STRIP} name="the project agent" phase={null} /></span>}
      </SidebarMenuSubItem>
      <li aria-hidden className="mx-2 mb-1 mt-1 h-px list-none bg-foreground/10" />
      <AnimatePresence initial={false}>{spot?.after === null ? ghost : null}</AnimatePresence>
      {entries.map((entry) => <Fragment key={entry.key}>
        {entry.kind === 'heading' ? <li className="list-none"><GroupHeading tone={entry.tone} count={entry.count} fold={{ open: !entry.collapsed, onToggle: () => onToggleGroup(`${project.id}/${entry.group}`) }}>{entry.label}</GroupHeading></li>
          : entry.kind === 'pile' ? <StackPile head={entry.head.name} members={entry.members} inset={INSET.stacked} guides={FIRST_GUIDES} selectedId={selectedId} onExpand={() => folds.fold(project.id, entry.head.id, false)} onOpen={folds.openFromPile} />
          : row(entry.item, entry.stacked, entry.dimmed, false)}
        <AnimatePresence initial={false}>{spot?.after === entry.key ? ghost : null}</AnimatePresence>
      </Fragment>)}
      {items.length && !items.some((item) => matches(item, filter)) ? <li className="list-none px-2 py-1 text-[11px] text-muted-foreground">No workspaces match this filter</li> : null}
      {archived.length ? <SidebarMenuSubItem>
        <SidebarMenuSubButton render={<button type="button" onClick={() => setShowArchived((value) => !value)} aria-expanded={showArchived} />} icon={ArchiveGlyph}>Archived</SidebarMenuSubButton>
        <SidebarMenuBadge>{archived.length}</SidebarMenuBadge>
      </SidebarMenuSubItem> : null}
      {showArchived || archived.some((item) => item.id === selectedId) ? archived.map((item) => row(item, false, false, true)) : null}
    </SidebarMenuSub>
  </SidebarMenuItem>;
}

/**
 * The header's mode bar while choosing, over the page nav so nothing below moves: what is being chosen for which
 * workspace (its name scrolls its row into view), what the choice would do, Cancel (Esc) and, for waits-on and related,
 * Done (Enter).
 */
function PickerBar({ mode, source, items, restack, hover, onReveal, onCancel, onDone }: { mode: Mode; source: RowItem; items: readonly RowItem[]; restack: readonly RestackItem[]; hover: string | null; onReveal(): void; onCancel(): void; onDone(): void }) {
  const name = <button type="button" onClick={onReveal} className="font-semibold underline decoration-white/40 underline-offset-2 hover:decoration-white">{source.name}</button>;
  const named = (ids: readonly string[]) => ids.map((id) => items.find((item) => item.id === id)?.name ?? id).join(', ');
  let title: ReactNode;
  let detail: string;
  if (mode.kind === 'stack') {
    title = <>Stack {name} on…</>;
    const into = items.find((item) => item.id === hover);
    const carried = stackBelow(items, mode.id).length;
    detail = hover === 'top' ? 'Moves to the top level' : into ? `On ${into.name}${carried ? ` · its ${carried} stacked come too` : ''}` : 'Pick a workspace, or the project for top level';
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
    <button type="button" onClick={onCancel} title="Cancel (Esc)" className="h-7 shrink-0 rounded-[8px] px-2 text-caption font-medium hover:bg-white/15">Cancel</button>
    {mode.kind === 'stack' || mode.kind === 'head' ? null : <button type="button" onClick={onDone} title="Done (Enter)" className="h-7 shrink-0 rounded-[8px] bg-white px-2.5 text-caption font-semibold" style={{ color: ACCENT }}>Done</button>}
  </motion.div>;
}

const COLLAPSED_PROJECTS_KEY = 'gitspace.sidebar.collapsedProjects';
/** Project lifecycles the sidebar folds into its Archived projects group. */
const ARCHIVED_PROJECT: Record<string, true> = { archived: true, deleting: true };

/** Project ids whose workspaces the user folded away; missing, malformed, or unreadable storage folds nothing. */
function readCollapsedProjects(): ReadonlySet<string> {
  if (typeof window === 'undefined') return new Set();
  let parsed: unknown = null;
  try { parsed = JSON.parse(window.localStorage.getItem(COLLAPSED_PROJECTS_KEY) ?? 'null'); } catch { /* private mode or malformed */ }
  return new Set(Array.isArray(parsed) ? parsed.filter((id: unknown): id is string => typeof id === 'string') : []);
}

/** The workspace's width beside the board, and the narrowest the board gets beside it. */
const BESIDE_WIDTH = 700;
const BOARD_BESIDE_MIN = 640;
/** The list of what waits: its width, how far a drag takes it, and the least the workspace beside it keeps. */
const WAITS_WIDTH = 384;
const WAITS_MIN = 300;
const WAITS_BESIDE_MIN = 440;

/** The account sidebar. Stack, relation and phase changes made from it report in the stack pill, with Undo. */
export function AppSidebar(props: AppSidebarProps) {
  // On a phone the sidebar is a sheet over the page: whatever leaves it, for a page or a dialog, closes it first.
  const { isMobile, setOpenMobile } = useSidebar();
  const leaving = <Args extends unknown[]>(act: ((...args: Args) => void) | undefined) => act && isMobile ? (...args: Args): void => { setOpenMobile(false); act(...args); } : act;
  const { onView, onSelectWorkspace } = props;
  return <StackToasts><SidebarBody {...props} onView={leaving(onView) ?? onView} onSelectWorkspace={leaving(onSelectWorkspace) ?? onSelectWorkspace} onSelectProject={leaving(props.onSelectProject)} onNewWorkspace={leaving(props.onNewWorkspace)}
    onNewProject={leaving(props.onNewProject)} onOpenCommandK={leaving(props.onOpenCommandK)} onOpenSettings={leaving(props.onOpenSettings)} onOpenProjectSettings={leaving(props.onOpenProjectSettings)} onOpenProjectAutomations={leaving(props.onOpenProjectAutomations)} /></StackToasts>;
}

function SidebarBody({ view, onView, selected, selectedSummary, projects, onSelectProject, onSelectWorkspace, onReleaseMachines, releasePendingSpaceId = null, onArchive, onRestore, onDelete, onRename, onNewWorkspace, onNewProject, onOpenCommandK, onOpenSettings, onOpenProjectSettings, onOpenProjectAutomations, failedAutomationRuns = 0, deployment, onSetRelations, onSetPhase, onChangeStack, onUndoStackChange }: AppSidebarProps) {
  const [collapsedProjects, setCollapsedProjects] = useState(readCollapsedProjects);
  const [collapsedGroups, setCollapsedGroups] = useState(readCollapsedGroups);
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const viewer = useHandle();
  // The footer names the person signed in, not the account: a Member sees their own name.
  const userName = viewer?.viewerName || 'Your account';
  const [storedGroupBy, setStoredGroupBy] = useState(readGroupBy);
  const [storedPicked, setStoredPicked] = useState(readPicked);
  // A drag past the snap width shows the list as the board's columns before the board opens.
  const [reflowing, setReflowing] = useState(false);
  const board = view === 'board';
  // On the board its URL says which view it shows, which projects, and how the columns group.
  const boardLocation = board ? readBoardLocation(new URL(window.location.href)) : null;
  const groupBy = boardLocation?.group ?? storedGroupBy;
  const picked = boardLocation?.projects ?? storedPicked;
  // What waits for the viewer, while the board lists it; null in the columns, and outside the account's Inbox.
  const waits = useWaits();
  // A phone has no room for the list beside a page: it is a sheet over the page, and the whole board is the page itself.
  const { width, setWidth, isResizing, isMobile, setOpenMobile } = useSidebar();
  const boardPage = isMobile && board && !selected;
  const listed = waits !== null && !reflowing && (!isMobile || boardPage);
  const columns = isMobile ? boardPage && waits === null : board && waits === null || reflowing;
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
  // Under the account's InboxProvider the Board entry counts the Inbox's rows; elsewhere, the orange workspaces.
  const inboxed = useContext(InboxSourcesContext) !== null;
  const toast = useStackToast();
  const collapseProject = (projectId: string, collapse: boolean): void => {
    const next = new Set(collapsedProjects);
    if (collapse) next.add(projectId);
    else next.delete(projectId);
    setCollapsedProjects(next);
    try { window.localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
  };
  const keepGroupBy = (next: SidebarGroupBy): void => {
    setStoredGroupBy(next);
    storeGroupBy(next);
  };
  const keepPicked = (next: readonly string[]): void => {
    setStoredPicked(next);
    storePicked(next);
  };
  const chooseGroupBy = (next: SidebarGroupBy): void => {
    keepGroupBy(next);
    if (board) setBoard({ view: 'all', group: next, projects: picked });
  };
  const pick = (next: readonly string[]): void => {
    keepPicked(next);
    if (board) setBoard({ view: waits ? 'waits' : 'all', group: groupBy, projects: next });
  };
  const toBoard = (): void => { if (!board) openBoard({ view: 'waits', group: groupBy, projects: picked }); };
  // The workspace the list opens with: the one beside the board, else the last one opened, else the board's first.
  const lastOpen = useRef<{ projectId: string; workspaceId: string } | null>(null);
  useEffect(() => { if (selected?.workspaceId) lastOpen.current = { projectId: selected.projectId, workspaceId: selected.workspaceId }; }, [selected?.projectId, selected?.workspaceId]);
  // The list goes on as the board left it: its grouping and its project pick.
  const toList = (): void => {
    keepGroupBy(groupBy);
    keepPicked(picked);
    const first = scoped.flatMap((project) => runsOf(items.filter((item) => item.workspace.projectId === project.id)).flatMap((run) => run.map(({ item }) => item)))[0];
    foldBoard(selected ? null : lastOpen.current ?? (first ? { projectId: first.workspace.projectId, workspaceId: first.id } : null));
  };
  // The open pane's status shows on its row; the row keeps the directory's last-message preview.
  const shown = projects.map((project) => selectedSummary && selected?.projectId === project.id
    ? selected.workspaceId === null
      ? { ...project, baseSummary: selectedSummary }
      : { ...project, workspaces: project.workspaces.map((workspace) => workspace.id === selected.workspaceId ? { ...workspace, summary: { ...selectedSummary, preview: selectedSummary.preview ?? workspace.summary?.preview ?? null, goal: selectedSummary.goal ?? workspace.summary?.goal ?? null, stateSince: workspace.summary?.stateSince ?? null, waitingSince: workspace.summary?.waitingSince ?? null, handleHolders: workspace.summary?.handleHolders ?? [] } } : workspace) }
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
  const { starredIds, starredOrder, toggleStar } = usePersonalStars();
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
  const items = everyItem.filter((item) => scoped.some((project) => project.id === item.workspace.projectId));
  const modeProject = mode ? shown.find((project) => project.id === mode.projectId) : undefined;
  const modeItems = modeProject ? modeProject.workspaces.filter((workspace) => !workspace.closedAt).map((workspace) => rowItem(workspace, modeProject.graph, viewer, starredIds)) : [];
  const source = mode ? modeItems.find((item) => item.id === mode.id) : undefined;
  const leave = (): void => { setMode(null); setPickHover(null); };
  // The workspace being chosen for left the list (archived, deleted): nothing is left to choose for.
  useEffect(() => { if (mode && !source) leave(); });
  // A stack collapsed to a pile stays collapsed while its member opened from the pile (`keepFolded`) or collapsed while
  // selected shows; a member opened any other way (its URL, search, a pill, the board) expands its stack.
  const [collapsedStacks, setCollapsedStacks] = useState(readCollapsedStacks);
  const keepFolded = useRef<string | null>(null);
  const foldStack = (projectId: string, headId: string, fold: boolean): void => {
    const next = new Set(collapsedStacks);
    if (fold) { next.add(`${projectId}/${headId}`); keepFolded.current = selected?.workspaceId ?? null; } else next.delete(`${projectId}/${headId}`);
    setCollapsedStacks(next);
    storeCollapsedStacks(next);
  };
  const selectedProject = selected ? shown.find((project) => project.id === selected.projectId) : undefined;
  const selectedOpen = selectedProject?.workspaces.filter((workspace) => !workspace.closedAt).map((workspace) => rowItem(workspace, selectedProject.graph, viewer, starredIds)) ?? [];
  const selectedRoot = selected?.workspaceId ? stackRoot(selectedOpen, selected.workspaceId) : null;
  const hiddenIn = selected && selectedRoot && selectedRoot !== selected.workspaceId && collapsedStacks.has(`${selected.projectId}/${selectedRoot}`) ? selectedRoot : null;
  useEffect(() => {
    if (!selected?.workspaceId || keepFolded.current === selected.workspaceId) return;
    keepFolded.current = null;
    if (hiddenIn) foldStack(selected.projectId, hiddenIn, false);
  }, [selected?.projectId, selected?.workspaceId, hiddenIn]);
  const folds: StackFolds = {
    folded: collapsedStacks, fold: foldStack,
    openFromPile: (item) => { keepFolded.current = item.id; onSelectWorkspace(item.workspace); },
  };
  const edit: EditRelations | null = onSetRelations ? (item, after, text) => {
    const before = relationsOf(item);
    void onSetRelations(item.id, after, before).then(
      (applied) => toast.applied(text, async () => { await onSetRelations(item.id, before, applied); }),
      (failure: unknown) => toast.refused(failure, 'Change relations'),
    );
  } : null;
  const move: MovePhase | null = onSetPhase ? (item, phase) => {
    const previous = item.phase;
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
  // The board's width: the page's, or what the workspace beside it leaves; the list's, as a drag left it. The edge sets
  // the width live while it moves. The kit provider resets the width to its own prop in its mount effect, which runs after
  // this component's: the width is set once the effects of the render have run.
  const [listWidth, setListWidth] = useState(width);
  const viewport = useViewportWidth();
  // The list of what waits keeps its width beside a workspace; with none to open beside it, it has the page.
  const [waitsWidth, setWaitsWidth] = useState(WAITS_WIDTH);
  const waitsShown = selected || waits?.todo.length ? Math.max(WAITS_MIN, Math.min(waitsWidth, viewport - WAITS_BESIDE_MIN)) : viewport;
  const wanted = boardPage ? '100%' : waits ? `${waitsShown}px` : board ? `${selected ? Math.max(BOARD_BESIDE_MIN, viewport - BESIDE_WIDTH) : viewport}px` : listWidth;
  useEffect(() => { if (!isResizing && width !== wanted) queueMicrotask(() => setWidth(wanted)); });
  // B opens and folds the board; Escape outside the workspace closes the one beside the columns.
  useEffect(() => {
    if (!onScreen) return;
    const key = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || mode || typing(event.target)) return;
      const target = event.target;
      if (event.key === 'b' || event.key === 'B') { event.preventDefault(); if (board) toList(); else toBoard(); }
      if (event.key === 'Escape' && board && !waits && selected && (target === document.body || (target instanceof Node && scroller.current?.contains(target)))) closeBeside();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const release = (released: number): void => {
    setReflowing(false);
    if (board && selected && released >= window.innerWidth - CLOSE_BESIDE_SLOP) { closeBeside(); return; }
    if (released >= BOARD_SNAP) {
      const all: BoardState = { view: 'all', group: groupBy, projects: picked };
      if (!board) openBoard(all);
      else if (waits) setBoard(all);
      return;
    }
    if (waits) { setWaitsWidth(released); return; }
    setListWidth(`${released}px`);
    if (board) toList();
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
  const filters = <FilterBar projects={active} items={items} everyItem={everyItem} filter={filter} onFilter={setFilter} groupBy={groupBy} onGroupBy={chooseGroupBy} picked={pickedIds} onPick={pick} inline={columns} resting={mode !== null} />;
  const boardMove = move ? (item: RowItem, phase: WorkspaceView['phase']): void => {
    const why = phaseRefusal(everyItem.filter((other) => other.workspace.projectId === item.workspace.projectId), item, phase);
    if (why) toast.refused(new Error(why), 'Change phase');
    else move(item, phase);
  } : null;
  // State's and Phase's folded groups: the board's columns by group, the list's headings by project and group.
  const foldedGroups: ReadonlySet<string> = new Set(groupBy === 'project' ? [] : collapsedGroups[groupBy]);
  const toggleGroup = (group: string): void => {
    if (groupBy === 'project') return;
    const folded = collapsedGroups[groupBy];
    const next = { ...collapsedGroups, [groupBy]: folded.includes(group) ? folded.filter((key) => key !== group) : [...folded, group] };
    setCollapsedGroups(next);
    storeCollapsedGroups(next);
  };
  const rowProps = { selected, deployment, onSelectProject, onSelectWorkspace, onReleaseMachines, releasePendingSpaceId, onArchive: archive, onRestore, onDelete, onRename, onNewWorkspace, onOpenProjectSettings, onOpenProjectAutomations, filter, groupBy, collapsedGroups: foldedGroups, onToggleGroup: toggleGroup, hovered, onHover: setHovered, picker, edit, move, change, folds };
  return <Sidebar ref={scroller} variant="inset" rail={false} collapsible={boardPage ? 'none' : undefined}>
    {isMobile ? null : <SidebarEdge onReflow={setReflowing} onRelease={release} />}
    <SidebarHeader>
      <div className={columns ? 'flex items-center gap-3 max-md:flex-wrap max-md:gap-y-2' : listed ? 'flex flex-col gap-2' : undefined}>
        <div className={columns ? 'relative w-[264px] shrink-0 max-md:w-full' : 'relative'}>
          <nav aria-label="Navigate" aria-hidden={mode ? true : undefined} className={`flex items-center justify-between gap-1 px-0.5 transition-opacity duration-200 ${mode ? 'pointer-events-none opacity-0' : ''}`}>
            {inboxed ? <InboxBoardRailButton active={board} onClick={toBoard} /> : <BoardRailButton needs={everyItem.filter((item) => item.state === 'needs-you').length} active={board} onClick={toBoard} />}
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
            {mode && source ? <PickerBar mode={mode} source={source} items={modeItems} restack={modeProject ? restackItems(modeProject) : []} hover={pickHover} onCancel={leave} onDone={done}
              onReveal={() => scroller.current?.querySelector(`[data-workspace="${CSS.escape(mode.id)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })} /> : null}
          </AnimatePresence>
        </div>
        {columns || listed ? <BoardHeader view={inboxed ? waits && !reflowing ? 'waits' : 'all' : null} onShow={(next) => setBoard({ view: next, group: groupBy, projects: picked })} reflowing={reflowing} onSidebarView={board && !selected && !isMobile ? toList : null}>
          {listed && active.length > 1 ? <span className="min-w-0 text-[11px] text-muted-foreground"><ProjectFilter projects={active} items={everyItem} filter="all" picked={pickedIds} onPick={pick} /></span> : null}
        </BoardHeader> : null}
      </div>
    </SidebarHeader>

    {columns ? <div className="flex min-h-0 flex-1 flex-col">
      {filters}
      <BoardColumns groupBy={groupBy} filter={filter} selectedId={board ? selected?.workspaceId ?? null : null}
        projects={scoped.map((project) => ({ id: project.id, name: project.name, items: items.filter((item) => item.workspace.projectId === project.id), pullRequests: project.graph?.pullRequests ?? {} }))}
        onOpen={(item) => { if (board) openBeside(item.workspace.projectId, item.id); else onSelectWorkspace(item.workspace); }}
        collapsed={foldedGroups} onToggleGroup={toggleGroup} onMove={boardMove} onNewWorkspace={onNewWorkspace} />
    </div>
      : listed && waits ? <WaitsList waits={waits} projectNames={new Map(active.map((project) => [project.id, project.name]))}
        workspaces={new Map(everyItem.map((item) => [item.id, { item, pulls: active.find((project) => project.id === item.workspace.projectId)?.graph?.pullRequests?.[item.id] ?? [] }]))}
        mayArchive={(projectId) => archiveAll !== null && allows(projectId, 'workspace.archive')} onArchive={(row) => void archive?.(row.key)} onArchiveAll={(rows) => void archiveAll?.(rows)}
        empty={<NothingWaits working={items.filter((item) => item.state === 'running').length} workspaces={items.length} onAll={() => setBoard({ view: 'all', group: groupBy, projects: picked })} onEveryProject={pickedIds.length ? () => pick([]) : null} />} />
      : <>
        <SidebarContent data-return-scroll="sidebar">
          {filters}
          {/* A short window has no room to hold these above the projects: they scroll away with the filters. */}
          {(starredItems.length > 0 || recentItems.length > 0) ? <div data-sidebar-sticky-shortcuts className="sticky top-0 z-20 max-h-[38vh] shrink-0 overflow-y-auto border-b border-border bg-background pb-1.5 shadow-[0_6px_14px_-6px_rgba(0,0,0,0.45)] [@media(max-height:600px)]:static [@media(max-height:600px)]:max-h-none">
          {starredItems.length > 0 ? <SidebarGroup collapsible>
            <SidebarGroupLabel>Starred</SidebarGroupLabel>
            <ul className="flex flex-col gap-0.5 px-1">
              {starredItems.map((item) => {
                const ownerProject = active.find((entry) => entry.id === item.workspace.projectId);
                const projectName = ownerProject?.name ?? item.workspace.projectId;
                const isSelected = selected?.workspaceId === item.id;
                const pulls = ownerProject?.graph?.pullRequests?.[item.id] ?? [];
                const title = [item.name, projectName, item.branch, item.summary ? summaryLabel(item.summary) : null].filter(Boolean).join(' · ');
                return <WorkspaceRow
                  key={`star:${item.id}`}
                  shortcutSection="starred"
                  item={item}
                  kin="none"
                  selected={isSelected}
                  inset={8}
                  guides={[]}
                  dimmed={false}
                  title={title}
                  target={null}
                  onHover={() => {}}
                  onClick={() => onSelectWorkspace(item.workspace)}
                  caption={active.length > 1 ? <span className="min-w-0 shrink-[1000] truncate text-[10.5px] text-muted-foreground/75">{projectName}</span> : null}
                  meta={<><PhaseTag phase={item.phase} /><PrChips pulls={pulls} /></>}
                  override={null}
                  flags={<>{item.workspace.definition?.remote?.behind ? <BehindOriginGlyph branch={item.branch} /> : null}{launchedFrom(deployment, item.id) ? <LaunchedGlyph /> : null}</>}
                  actions={<Tooltip content="Remove star" side="right">
                    <SidebarMenuAction aria-label={`Remove star from ${item.name}`} onClick={() => toggleStar(item.id)} className="text-amber-500">
                      <Star01 width={13} height={13} strokeWidth={1.75} className="fill-amber-400 text-amber-500" />
                    </SidebarMenuAction>
                  </Tooltip>}
                />;
              })}
            </ul>
          </SidebarGroup> : null}
          {recentItems.length > 0 ? <SidebarGroup collapsible>
            <SidebarGroupLabel>Recent</SidebarGroupLabel>
            <SidebarGroupActions>
              <select
                aria-label="Recent sessions limit"
                value={recentState.limit}
                onChange={(event) => setRecentLimit(Number(event.target.value) as RecentLimit)}
                className="h-5 rounded bg-transparent px-1 text-[10.5px] text-muted-foreground hover:bg-hover hover:text-foreground focus:outline-none"
              >
                {RECENT_LIMIT_OPTIONS.map((count) => <option key={count} value={count}>Last {count}</option>)}
              </select>
            </SidebarGroupActions>
            <ul className="flex flex-col gap-0.5 px-1">
              {recentItems.map(({ item }) => {
                const ownerProject = active.find((entry) => entry.id === item.workspace.projectId);
                const projectName = ownerProject?.name ?? item.workspace.projectId;
                const isSelected = selected?.workspaceId === item.id;
                const pulls = ownerProject?.graph?.pullRequests?.[item.id] ?? [];
                const title = [item.name, projectName, item.branch, item.summary ? summaryLabel(item.summary) : null].filter(Boolean).join(' · ');
                return <WorkspaceRow
                  key={`recent:${item.id}`}
                  shortcutSection="recent"
                  item={item}
                  kin="none"
                  selected={isSelected}
                  inset={8}
                  guides={[]}
                  dimmed={false}
                  title={title}
                  target={null}
                  onHover={() => {}}
                  onClick={() => onSelectWorkspace(item.workspace)}
                  caption={active.length > 1 ? <span className="min-w-0 shrink-[1000] truncate text-[10.5px] text-muted-foreground/75">{projectName}</span> : null}
                  meta={<><PhaseTag phase={item.phase} /><PrChips pulls={pulls} /></>}
                  override={null}
                  flags={<>{item.workspace.definition?.remote?.behind ? <BehindOriginGlyph branch={item.branch} /> : null}{launchedFrom(deployment, item.id) ? <LaunchedGlyph /> : null}</>}
                  actions={<Tooltip content="Star workspace" side="right">
                    <SidebarMenuAction aria-label={`Star ${item.name}`} onClick={() => toggleStar(item.id)}>
                      <Star01 width={13} height={13} strokeWidth={1.75} />
                    </SidebarMenuAction>
                  </Tooltip>}
                />;
              })}
            </ul>
          </SidebarGroup> : null}
          </div> : null}
          <SidebarGroup collapsible>
            <SidebarGroupLabel>Projects</SidebarGroupLabel>
            <SidebarGroupActions>
              {onNewProject ? <Tooltip content="New project" side="top">
                <SidebarGroupAction aria-label="New project" onClick={onNewProject}><FolderPlus width={16} height={16} strokeWidth={1.5} /></SidebarGroupAction>
              </Tooltip> : null}
            </SidebarGroupActions>
            <SidebarMenu>
              {scoped.map((project) => <ProjectRows key={project.id} {...rowProps} project={project} archived={false} collapsed={collapsedProjects.has(project.id)} onCollapse={collapseProject} />)}
              {archivedProjects.length && !pickedIds.length ? <SidebarMenuItem>
                <SidebarMenuButton icon={ArchiveGlyph} aria-expanded={archivedOpen} onClick={() => setShowArchivedProjects((value) => !value)}>Archived projects</SidebarMenuButton>
                <SidebarMenuBadge>{archivedProjects.length}</SidebarMenuBadge>
              </SidebarMenuItem> : null}
              {archivedOpen && !pickedIds.length ? archivedProjects.map((project) => <ProjectRows key={project.id} {...rowProps} project={project} archived collapsed={!openArchivedProjects.has(project.id)} onCollapse={collapseArchivedProject} />) : null}
            </SidebarMenu>
          </SidebarGroup>
        </SidebarContent>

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
