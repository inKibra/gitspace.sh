import { useHoldReload } from './reload-holds.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import type { AskBlock, TransportBlock, TurnBlock } from '@gitspace/blocks';
import type { SessionControlView, StackStatus } from '@gitspace/protocol';
import type { AgentSessionRenderState, SessionHistoryPage, SessionHistoryPageRequest } from '@gitspace/protocol-agent';
import type { RuntimeMessageDecision, SessionControlView as RuntimeSessionControlView } from '@gitspace/protocol-runtime/session-controls';
import type { CommentAnchor, CarriedComment, IncludedNote, SentAnswer } from '@gitspace/protocol-runtime/comments';
import type { WorkspaceStatusColor, WorkspaceStatusSummary } from '@gitspace/protocol-workspace';
import type { BaseRewrite, RemoteBranchState, WorkspaceLifecycle } from '@gitspace/protocol/project-authority';
import { workspaceLayoutOf } from '@gitspace/protocol/workspace-repositories';
import {
  Badge,
  Button,
  CheckboxGroup,
  CheckboxItem,
  Dialog,
  DropdownContent,
  DropdownLabel,
  DropdownMenu,
  DropdownTrigger,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  InputField,
  InputGroup,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SidebarInset,
  SidebarInsetTopbar,
  SidebarProvider,
  Tooltip,
  useShape,
} from '@gitspace/ui';
import { Archive, ArrowDown, Check, ChevronDown, GitBranch01, RefreshCcw01, Star01, Terminal, XClose } from '@untitledui/icons';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AccountSidebarContext, AppSidebar, PhaseMenuItems, PhasePermissionContext, type AppSidebarProps, type SidebarDeploymentProps, type SidebarProject, type SidebarSpaceSummary } from './AppSidebar.js';
import { LinePartContext } from './inbox/line-part.js';
import { LineReview } from './inbox/LineReview.js';
import { LastMessage } from './chat/LastMessage.js';
import { phaseRefusal } from './sidebar/stack-rules.js';
import { StackToasts, useStackToast } from './sidebar/stack-toast.js';
import { Composer, type ComposerProps, type SendBehavior } from './Composer.js';
import type { ArtifactUploadClient } from './inspector/artifact-upload.js';
import { InspectorLayout } from './inspector/inspector-shared.js';
import { InspectorButton } from './inspector/InspectorButton.js';
import { useCardRoom, type InspectorSection } from './inspector/mini-map.js';
import { useInference } from './InferenceContext.js';
import { AccountDirectoryContext } from './useAccountDirectory.js';
import type { AppView } from './routes.js';
import type { LibrarySkill } from '@gitspace/protocol/skills-contract';
import type { InferenceProfile } from '@gitspace/protocol/inference';
import { AskBlockView } from './chat/AskCards.js';
import { OutsideJournalOpenContext } from './chat/EventCards.js';
import { TurnTranscript } from './chat/TurnTranscript.js';
import { VirtualTranscript } from './VirtualTranscript.js';
import { TranscriptTurnTimeline } from './TranscriptTurnTimeline.js';
import type { TranscriptHistory } from './useTranscriptHistory.js';
import { LoginCard, useLoginNeed } from './joining/LoginCard.js';
import { SignInCards } from './SignInCards.js';
import { WorkspaceTerminals, type WorkspaceTerminalsProps } from './WorkspaceTerminals.js';
import { WorkspacePicker, type WorkspacePickerItem } from './WorkspacePicker.js';
import { glyph } from './glyph.js';
import { MessageOrNote } from './message-or-note.js';
import { ReviewNavigation } from './ReviewStrip.js';
import { UnfinishedComments } from './comments/UnfinishedComments.js';
import { ResourceLink, ResourceNavigation } from './ResourceNavigation.js';
import { requestFromShowParam, SHOW_PARAM, type ViewRequest } from './viewer/live-view.js';
import { ResourceFiles, type ResourceFile } from './resource-files.js';
import type { WorkspaceDraftBinding, WorkspaceDraftCapture } from './workspace-draft.js';
import { branchFrom, nameFrom } from './workspace-name.js';
import { PrChips, StatusBadge } from './sidebar/parts.js';
import { ProjectGraphsContext } from './sidebar/project-graph.js';
import { githubRepositoryOf, type GitHubRemoteReach } from '@gitspace/protocol/github';
import { usePersonalStars } from './personal-stars.js';
import { BlockReferences, type BlockReferenceTargets } from './blocks/references.js';
import { GuideSectionNavigation } from './chat/staging.js';
import { anchorEntity } from './comments/CommentLayer.js';
import { DocumentNavigation } from './comments/context.js';
import { WorkspaceNotes } from './notes-context.js';
import { OutgoingMessages, useOutbox, type OutboxArrivals, type SentMessage } from './chat/outbox.js';
import { Toasts, useToasts } from './toasts.js';
import { GhostGlyph } from './ghost/ghost-parts.js';
import { GhostMainTranscript, GhostWorkspace } from './ghost/GhostEntry.js';
import { GhostDock } from './ghost/GhostWindow.js';
import { composeInWorkspace, finishGhostRequest, summonGhost, useGhostRequest, useGhosts, type GhostSubject } from './ghost/ghost-store.js';
import { QuestionCardsContext } from './QuestionCards.js';
import { RemoteReachPanel, rememberGitHubInstall } from './GitHubAccess.js';
import { useNow, usePaneActive, usePaneLink, usePaneReturn, usePaneRoot } from './pane.js';
import { rpcClient } from './rpc-client.js';
import { parseResourceUri } from '@gitspace/protocol/resource-uri';
import { navigateProductUrl, selectInspection, settingsUrl, type SettingsPageId } from './routes.js';
import { PayerLine } from './PayerLine.js';

/**
 * Where a space lives right now. A cloud runtime workspace lives in the cloud and reports its own status (machines are
 * only execution caches); a legacy space is held by a machine, released, or not yet known from the account placement table.
 */
export type SpaceHolderView =
  | { kind: 'cloud' }
  | { kind: 'held'; machineId: string; label: string }
  | { kind: 'released' }
  | { kind: 'unknown' };

export interface WorkspaceView {
  kind: 'workspace';
  id: string;
  projectId: string;
  projectName: string;
  name: string;
  branch: string;
  phase: 'plan' | 'code' | 'review' | 'ship';
  generation: number;
  possessedBy: string;
  holder: SpaceHolderView;
  status: WorkspaceStatusSummary;
  closedAt: Date | null;
  /** Workspace ids (project-local): `stackedOn` is the single branch parent, merge order and branch content; `dependsOn`
   * (waits on) and `relatedTo` are planning labels that never block anything, and never include `stackedOn`. */
  relations: { dependsOn: readonly string[]; relatedTo: readonly string[]; stackedOn: string | null };
  /** Derived by the project's relation checks: its open waits-on, the open workspaces waiting on it, every finding, and,
   * when stacked, its branch's position against its parent (null when unstacked or unread). */
  stack: { waitsOn: readonly string[]; blocks: readonly string[]; findings: ReadonlyArray<{ code: string; message: string; workspaceId: string | null }>; position: StackStatus | null };
}
export interface ProjectLifecycleView {
  id: string;
  name: string;
  lifecycle: 'cloud-only' | 'provisioning' | 'active' | 'archiving' | 'archived' | 'restoring' | 'failed' | 'deleting';
  repositoryReference: string | null;
  baseBranch: string;
  role: 'gitspace-source' | null;
  source: { release: string | null; branch: string | null; commit: string | null } | null;
  revision: number;
  /** The base branch on the origin; null until first checked. */
  remote: RemoteBranchState | null;
  /** The base branch against an origin that rewrites it; absent while nothing was recorded, and from older servers. */
  rewrite?: BaseRewrite;
  /** The project's repositories; absent from older servers. */
  repositories?: ReadonlyArray<{ id: string; url: string | null; path: string; baseBranch: string }>;
  archivedAt: Date | null;
  updatedAt: Date;
}
export interface ProjectAgentView {
  kind: 'project';
  id: string;
  projectId: string;
  projectName: string;
  name: string;
  branch: string;
  phase: null;
  possessedBy: string;
  holder: SpaceHolderView;
  status: WorkspaceStatusSummary;
  generation: number;
  closedAt: Date | null;
}
export type AgentScopeView = WorkspaceView | ProjectAgentView;

export interface ArtifactView {
  url: string;
  name: string;
  path: string;
  scope: 'base' | 'workspace';
  size: number;
  mediaType?: string;
}

export interface SessionControlsProps {
  value: RuntimeSessionControlView;
  selectionReadOnly?: boolean;
  onCycleRole(direction: 'forward' | 'backward'): Promise<void>;
  onSetModel(provider: string, model: string): Promise<void>;
  onSetThinking(thinking: string | null): Promise<void>;
  onSetFast(enabled: boolean): Promise<void>;
  onSetGoal(enabled: boolean): Promise<void>;
  onCompact(instructions?: string): Promise<void>;
  onClearQueue(): Promise<void>;
  onRemoveQueuedMessage(kind: 'steering' | 'followUp', index: number): Promise<void>;
  onPromoteQueuedMessage(index: number): Promise<void>;
  /** Cancels an automation run waiting in this conversation's queue, then rereads the queue it left. */
  onDismissAutomationRun(runId: string): Promise<void>;
  onStop(): Promise<void>;
  onNavigateTree(entryId: string): Promise<void>;
  onReadHistory?(request: SessionHistoryPageRequest, signal: AbortSignal): Promise<SessionHistoryPage>;
}

export interface CreateProjectInput { name: string; baseBranch: string | null; repositoryUrl: string | null; /** The project's other repositories, each in its own folder beside the first; absent for a project of one. */ extraRepositoryUrls?: string[] }
export interface CreateWorkspaceInput { projectId: string; name: string; branch: string; phase: WorkspaceView['phase']; sourceKind: 'base' | 'branch' | 'workspace' | 'pull-request' | 'tag' | 'commit'; sourceRef: string; dependsOn: readonly string[]; /** The project repositories it checks out, by id; absent (every one) for a project of one repository. */ repositories?: string[]; /** Conversation context handoff when `sourceKind` is `'workspace'` or `'base'`. */ context?: { mode: 'none' } | { mode: 'clone' } | { mode: 'select'; compaction?: boolean; entries?: Array<number | [number, number]>; drive?: string[]; ghostRef?: boolean }; /** Optional initial prompt submitted to start the workspace after creation. */ prompt?: string }
export interface CreateWorkspaceLaunch { projectId: string; phase?: WorkspaceView['phase']; sourceKind?: CreateWorkspaceInput['sourceKind']; sourceRef?: string; contextChoice?: 'none' | 'clone' | 'select'; /** What the dialog starts filled in with, for the person to change. */ words?: { name: string; branch: string; prompt: string }; /** Told of the workspace once it is made. */ onCreated?(workspaceId: string): void }
export const OpenCreateWorkspaceContext = createContext<((launch: CreateWorkspaceLaunch) => void) | null>(null);
export interface ProviderAuthView { id: string; name: string; hasAuth: boolean }
export interface GitSpaceShellProps {
  project: { id?: string; name: string; repository: string; connected: boolean };
  workspace: AgentScopeView;
  baseSpace: ProjectAgentView;
  workspaces: WorkspaceView[];
  projects?: readonly ProjectLifecycleView[];
  /** `retry`: the agent's model request failed and is tried again `at` (an ISO time); `error` says why it failed.
   * `failureId`: which failure `errorMessage` is of, so that dismissing one does not silence the next. */
  mainAgent: { id: string; title: string; state: AgentSessionRenderState; model: string; recovering?: boolean; controlsAvailable?: boolean; errorMessage?: string | null; failureId?: string; failed?: boolean; retry?: { at: string; error: string } | null } | null;
  turns: TurnBlock[];
  transcript?: TranscriptHistory;
  /** `saved`: the rows shown are this browser's saved copy, not yet replaced by the server's. */
  history?: { loading: boolean; saved?: boolean; error: string | null; onRetry(): void };
  transport: TransportBlock[];
  artifacts: ArtifactView[];
  /** Cloud runtime status is independent of the directory's machine placement projection. */
  runtimeSummary?: SidebarSpaceSummary;
  machines?: Array<{ id: string; label: string }>;
  /** `text` names each attachment with an `<attachment … />` tag (`chatAttachmentTag`); the files are already in the
   * drive. `decisions`: the decisions staged in the composer that go with the message; `comments`: the ids of the
   * staged comments that go with it, whose lines and data the workspace adds after `text`; `answers`: the staged
   * answers that go with it, which the workspace records as their questions' answers and adds after `text`; `notes`: the
   * workspace notes the person included, each with the text they send for it, which the account adds after `text`. */
  onSend?: (text: string, behavior?: SendBehavior, draft?: Pick<WorkspaceDraftCapture, 'draftRevision' | 'text'>, decisions?: RuntimeMessageDecision[], comments?: readonly CarriedComment[], answers?: readonly SentAnswer[], notes?: readonly IncludedNote[]) => void | Promise<void>;
  draft?: WorkspaceDraftBinding;
  /** Present when composer attachments may be uploaded into the session's drive under `uploads/<date>/`. */
  artifactUpload?: ArtifactUploadClient;
  /** Runs a command of the workspace's session: the composer connects a pasted share link's tab with it. */
  sessionCommand?: ComposerProps['sessionCommand'];
  /** Turns a `drive://` address into a short-lived file URL for images, video and audio shown in messages: the file's
   * current version, or the version `hash` a message pinned it at. */
  resolveResourceFile?: (uri: string, hash: string | null) => Promise<ResourceFile>;
  sessionControls?: SessionControlsProps;
  controlsError?: string;
  onRetryControls?: () => void;
  onRetryAgent?: () => Promise<void>;
  /** Runs the agent again from its conversation as it is, without a message: after its last run ended unanswered. */
  onContinueAgent?: () => Promise<void>;
  /** Moves the open workspace's phase; `expectedPhase` is the phase the person last read (refused when it changed). */
  onSetWorkspacePhase?: (workspaceId: string, phase: WorkspaceView['phase'], expectedPhase: WorkspaceView['phase']) => void | Promise<void>;
  /** Fast-forwards the project's base branch from origin (Update base); offered on the project's Behind marker. */
  onUpdateBase?: () => Promise<void>;
  /** The project change running or failed; the project page's top bar shows it. */
  projectOperation?: ReactNode;
  onSetWorkspaceRelations?: (workspaceId: string, relations: WorkspaceView['relations']) => void | Promise<void>;
  sendPending?: boolean;
  sendError?: string;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSelectProject?: (projectId: string) => void;
  onArchiveWorkspace?: (workspaceId: string) => void | Promise<void>;
  onRenameWorkspace?: (workspaceId: string, name: string) => void | Promise<void>;
  onCreateProject?: (input: CreateProjectInput) => void | Promise<void>;
  /** Creates a workspace; resolves to its id when the host knows it (a ghost's draft then goes into its composer). */
  onCreateWorkspace?: (input: CreateWorkspaceInput) => void | Promise<void> | Promise<string>;
  /** Archives the project; `proof` is the person's `project.archive` step-up. */
  onArchiveProject?: (projectId: string, expectedRevision: number, proof: string | null) => void | Promise<void>;
  onRestoreProject?: (projectId: string, expectedRevision: number) => void | Promise<void>;
  /** Deletes the project with its workspaces; `proof` is the person's `project.delete` step-up. It stops, deleting
   * nothing, when the person stops at a running workspace's Git LFS changes, which leave its machine only after a commit. */
  onDeleteProject?: (projectId: string, expectedRevision: number, proof: string | null) => void | Promise<void>;
  onDeleteWorkspace?: (workspaceId: string) => void | Promise<void>;
  terminals?: WorkspaceTerminalsProps;
  /** Opens Settings on `page` (repository access opens `github`). */
  onOpenSettings?: (page?: SettingsPageId) => void;
  onNavigateView?: (view: AppView) => void;
  skills?: readonly LibrarySkill[];
  /** Opens the Inspector docked beside the conversation on first render. */
  defaultInspectorOpen?: boolean;
  /** `initialView` `review`: the Review Guide, or the changed files where there is none. `guideSection`: open the Review Guide at the section of this guide entity (`section:<id>`, `exhibit:<section id>:<path>`; a new `serial` opens it again). `driveFocus`: open the drive file a comment is on, scrolled to its anchor (a new `serial` opens it again). */
  renderInspector?: (onClose: () => void, initialView: InspectorSection | undefined, resource: ViewRequest | undefined, openTerminal: (name: string) => void, guideSection?: { entity: string; serial: number }, driveFocus?: { anchor: CommentAnchor; serial: number }, outsideTranscript?: { traceId: string; serial: number }) => ReactNode;
  /** What stands beside the conversation for the closed Inspector; `shown` false while it is open or the page is narrow. */
  renderClosedInspector?: (shown: boolean, onOpen: (target: InspectorSection | ViewRequest) => void) => ReactNode;
  renderEnvironmentStatus?: (onInspect: () => void, onRevealTerminal: (name: string) => void) => ReactNode;
  /** The project's Chatter button, in the header next to Ask a ghost; its pane drops down under it. */
  chatter?: ReactNode;
  /** A workspace's handle: its holders and the handle menu, in the header after its status. */
  handle?: ReactNode;
  /** What somebody asks of the workspace's holder, in a strip under the header. */
  strip?: ReactNode;
  /** A workspace's current notes, in a strip above the composer. */
  notes?: ReactNode;
  /** In place of the composer: the note bar of someone who does not hold the workspace's handle. */
  noteBar?: ReactNode;
  /** Over the composer, for as long as someone writes there after somebody else took the workspace: who holds it. */
  heldBy?: ReactNode;
  /** Machine-local model provider auth state; drives the composer's not-connected notice. */
  providers?: readonly ProviderAuthView[];
  /** Self-development: drives the sidebar's launched badges and launch actions. */
  deployment?: SidebarDeploymentProps | null;
  /** Shown in place of the transcript while the project's agent cannot read its repository and no machine bridges it;
   * the composer waits under `access.notice`. `card` gets the action that opens the Inspector's Environment, where a
   * machine is attached. */
  access?: { card(onAttachMachine: () => void): ReactNode; notice: string };
}

export const STATUS_COLOR: Record<WorkspaceStatusColor, string> = { dim: 'var(--muted-foreground)', green: '#22c55e', blue: '#3b82f6', orange: '#f97316', red: '#ef4444' };
export const PHASE_LABEL: Record<WorkspaceView['phase'], string> = { plan: 'Plan', code: 'Work', review: 'Review', ship: 'Ship' };
export const PHASES: readonly WorkspaceView['phase'][] = ['plan', 'code', 'review', 'ship'];
export function workspacePhaseLabel(phase: WorkspaceView['phase'] | null | undefined): string {
  return phase === null ? 'Unassigned' : phase === undefined ? 'Phase unknown' : PHASE_LABEL[phase];
}

function selectOptions(options: readonly { value: string; label: ReactNode; disabled?: boolean }[]): ReactNode {
  return <SelectContent>{options.map((option, index) => <SelectItem value={option.value} index={index} disabled={option.disabled} key={option.value}>{option.label}</SelectItem>)}</SelectContent>;
}

/** A worktree whose creation has not finished; its lifecycle outranks placement and runtime status. */
export type WorkspaceCreationState = Extract<WorkspaceLifecycle, 'provisioning' | 'failed'>;
const CREATION_STATUS: Record<WorkspaceCreationState, { label: string; color: WorkspaceStatusColor }> = {
  provisioning: { label: 'Creating…', color: 'orange' },
  failed: { label: 'Creation failed', color: 'red' },
};

export type SpaceStatusView = Pick<AgentScopeView, 'closedAt' | 'holder'> & { status?: AgentScopeView['status']; freshness?: 'fresh' | 'stale' | 'unknown'; creation?: WorkspaceCreationState };

/** The color of a workspace's stored status summary, except where that summary does not apply right now. */
export function workspaceStatusColor(space: SpaceStatusView): WorkspaceStatusColor {
  if (space.closedAt || space.holder.kind === 'released') return 'dim';
  if (space.creation) return CREATION_STATUS[space.creation].color;
  if (space.status?.primaryColor === 'red') return 'red';
  // A cloud workspace's status comes only from its runtime; one that reported nothing has nothing to flag.
  if (space.holder.kind === 'cloud' && (!space.status || space.status.primaryColor === 'dim')) return 'dim';
  // A summary that is not confirmed now is never shown as live work.
  if (space.holder.kind === 'unknown' || space.freshness === 'stale' || space.freshness === 'unknown' || !space.status || space.status.primaryColor === 'dim') return 'orange';
  return space.status.primaryColor;
}

export function workspaceStatusLabel(space: SpaceStatusView): string {
  if (space.closedAt) return 'Archived';
  if (space.creation) return CREATION_STATUS[space.creation].label;
  if (space.holder.kind === 'released') return 'Closed';
  if (space.status?.primaryColor === 'red') return 'Failed';
  if (space.holder.kind === 'cloud' && !space.status) return 'Cloud workspace';
  if (space.freshness === 'stale') return 'Status unavailable · last known status';
  if (space.holder.kind === 'unknown' || space.freshness === 'unknown' || !space.status) return 'Status unavailable';
  const { primaryColor, agents, machines, sync } = space.status;
  const state = primaryColor === 'green' ? 'Working'
    : primaryColor === 'blue' ? 'Waiting'
      : primaryColor === 'orange' ? agents.orange ? 'Needs you' : 'Sync conflict'
        : space.holder.kind === 'cloud' ? 'No activity' : 'Agent unavailable';
  const offline = machines.attached - machines.online;
  return [state, offline ? `${offline} ${offline === 1 ? 'machine' : 'machines'} offline` : null, sync.problems ? 'sync problem' : null].filter(Boolean).join(' · ');
}

/**
 * Header suffix while this session's admitted profile differs from the project's current assignment.
 * Running work keeps its admitted profile; the next turn is admitted with the assignment.
 */
export function pendingProfileChange(
  admitted: Pick<NonNullable<SessionControlView['inference']>, 'profileId' | 'profileRevision'> | undefined,
  next: Pick<InferenceProfile, 'id' | 'name' | 'revision'> | undefined,
): string | null {
  if (!admitted || !next) return null;
  if (admitted.profileId !== next.id) return `Next turn uses ${next.name}`;
  return admitted.profileRevision === next.revision ? null : `Next turn uses updated ${next.name}`;
}

/** Row suffix: the machine holding a legacy space, or `released` when it is closed in the cloud but not archived. */
export function spaceHolderLabel(space: Pick<AgentScopeView, 'closedAt' | 'holder'>): string | null {
  if (space.closedAt) return null;
  switch (space.holder.kind) {
    case 'held': return space.holder.label;
    case 'released': return 'released';
    case 'cloud':
    case 'unknown': return null;
  }
}

export function StatusDot({ color, pulse = false }: { color: WorkspaceStatusColor; pulse?: boolean }) {
  return <span className="status-dot" data-pulse={pulse || undefined} style={{ color: STATUS_COLOR[color] }} aria-hidden />;
}

/** A workspace's status dot: sidebar rows, header, picker, work pages, graph and overview all show this one. */
export function WorkspaceStatusDot({ space }: { space: SpaceStatusView }) {
  const color = workspaceStatusColor(space);
  return <StatusDot color={color} pulse={color === 'green'} />;
}

// ── Page scaffolding shared by the wide views ──
/** The origin has commits this branch lacks. On a project it is also the way to catch up: Update base fast-forwards the
 * project's copy, and the marker clears when the project list reports it current. The button reads only "Update"; its
 * tooltip and accessible name carry the full "Behind origin/<branch> · Update base". The origin check records whether
 * the branch is behind, not by how many commits, so no count is shown. */
function BehindOrigin({ branch, kind, checkedAt, onUpdate }: { branch: string; kind: 'project' | 'workspace'; checkedAt: string; onUpdate?: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const checked = `checked ${new Date(checkedAt).toLocaleString()}`;
  if (!onUpdate) return <Tooltip content={`origin/${branch} has commits this ${kind} lacks · ${checked}`} side="bottom"><Badge size="compact" color="amber">Behind origin/{branch}</Badge></Tooltip>;
  const action = `Behind origin/${branch} · Update base`;
  return <Tooltip content={`${action} · ${checked}`} side="bottom">
    <Button variant="secondary" size="compact" aria-label={action} leadingIcon={glyph(ArrowDown)} loading={pending} disabled={pending} onClick={() => { setPending(true); void onUpdate().finally(() => setPending(false)); }}>Update</Button>
  </Tooltip>;
}

export function PageHeader({ kicker, title, description, actions }: { kicker?: ReactNode; title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 pb-6">
    <div className="flex min-w-0 flex-[1_1_20rem] flex-col gap-1">
      {kicker ? <span className="text-caption text-muted-foreground">{kicker}</span> : null}
      <h1 className="text-display font-semibold tracking-tight text-foreground">{title}</h1>
      {description ? <p className="max-w-2xl text-body text-muted-foreground">{description}</p> : null}
    </div>
    {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
  </header>;
}
export function PageCanvas({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full"><div className={`mx-auto w-full max-w-5xl px-8 pb-24 pt-8 ${className}`}>{children}</div></ScrollArea>;
}
export function EmptyState({ icon, title, description, action }: { icon?: ReactNode; title: ReactNode; description?: ReactNode; action?: ReactNode }) {
  const shape = useShape();
  return <section className={`${shape.container} flex min-h-52 flex-col items-center justify-center gap-2 bg-surface-2 p-8 text-center shadow-surface-1`}>
    {icon ? <span className="text-muted-foreground">{icon}</span> : null}
    <strong className="text-subtitle font-semibold text-foreground">{title}</strong>
    {description ? <p className="max-w-md text-body text-muted-foreground">{description}</p> : null}
    {action ? <div className="pt-2">{action}</div> : null}
  </section>;
}

/** The top bar's mark while the transcript shows this browser's saved copy: a dot, pulsing while the latest loads. */
function SavedCopyIndicator({ loading }: { loading: boolean }) {
  return <Tooltip content={`Showing the copy saved in this browser${loading ? ' · loading the latest…' : ''}`} side="bottom">
    <span role="status" aria-label={`Showing the copy saved in this browser${loading ? ', loading the latest' : ''}`} className="flex shrink-0 items-center gap-1.5 text-caption text-muted-foreground"><StatusDot color="dim" pulse={loading} /><span className="max-lg:hidden">Saved copy</span></span>
  </Tooltip>;
}

/** How long the branch line shows that the copy succeeded. */
const BRANCH_COPIED_MS = 1500;

/** The workspace's branch under the composer's right edge, on `sm` and wider; a click copies it. */
function BranchLine({ branch }: { branch: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), BRANCH_COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return <div className="mt-1 flex justify-end max-sm:hidden">
    <button type="button" data-branch-line title={branch} aria-label={copied ? `Copied ${branch}` : `Copy branch ${branch}`}
      onClick={() => { void navigator.clipboard.writeText(branch).then(() => setCopied(true), () => setCopied(false)); }}
      className="pointer-events-auto flex max-w-full items-center gap-1 truncate font-mono text-caption text-muted-foreground hover:text-foreground">
      {copied ? <Check width={12} height={12} strokeWidth={1.5} /> : <GitBranch01 width={12} height={12} strokeWidth={1.5} />}<span className="truncate">{branch}</span>
    </button>
  </div>;
}

/** The seconds until the agent's failed model request is tried again, counted down each second. */
function RetryCountdown({ retry }: { retry: { at: string; error: string } }) {
  const now = useNow(1000);
  const seconds = Math.ceil((Date.parse(retry.at) - now) / 1000);
  return <>{seconds > 0 ? `Retrying in ${seconds} s` : 'Retrying now'} · the model request failed: {retry.error}</>;
}

// ── Agent canvas ──
function AgentCanvas({ workspace, mainAgent, sessionControls, controlsError, onRetryControls, onRetryAgent, onContinueAgent, turns, transcript, history, transport, onSend, draft, artifactUpload, sessionCommand, pending, error, providers, skills, access, notes, noteBar, heldBy, line }: {
  workspace: AgentScopeView;
  mainAgent: GitSpaceShellProps['mainAgent'];
  sessionControls?: SessionControlsProps;
  controlsError?: string;
  onRetryControls?: () => void;
  onRetryAgent?: GitSpaceShellProps['onRetryAgent'];
  onContinueAgent?: GitSpaceShellProps['onContinueAgent'];
  turns: TurnBlock[];
  transcript?: TranscriptHistory;
  history?: GitSpaceShellProps['history'];
  transport: TransportBlock[];
  onSend?: GitSpaceShellProps['onSend'];
  draft?: WorkspaceDraftBinding;
  artifactUpload?: ArtifactUploadClient;
  sessionCommand?: ComposerProps['sessionCommand'];
  pending: boolean;
  error?: string;
  providers?: readonly ProviderAuthView[];
  skills?: readonly LibrarySkill[];
  access?: { card: ReactNode; notice: string };
  notes?: ReactNode;
  noteBar?: ReactNode;
  heldBy?: ReactNode;
  /** In a line of the Inbox: the last message alone, to answer (with the composer) or to read. */
  line?: 'answer' | 'read';
}) {
  const shape = useShape();
  // An archived workspace's agent is gone; its banner offers a ghost of it instead.
  const ghostWorkspace = useContext(GhostWorkspace);
  const running = mainAgent ? mainAgent.state === 'running' || mainAgent.state === 'permission-needed' || mainAgent.state === 'retrying' : false;
  // Where a message the person sent lands: the transcript's messages of the person, or the session's queue.
  const outboxArrivals = useMemo((): OutboxArrivals => ({
    sent: transcript
      ? transcript.rows.flatMap((row): SentMessage[] => row.item.type === 'message' && row.item.role === 'user' ? [{ id: row.id, text: row.item.text, truncated: row.truncated }] : [])
      : turns.flatMap((turn) => [...(turn.user ? [turn.user] : []), ...turn.items].flatMap((item): SentMessage[] => item.type === 'message' && item.role === 'user' ? [{ id: item.id, text: item.text, truncated: false }] : [])),
    queue: [...(sessionControls?.value.queue.steering ?? []), ...(sessionControls?.value.queue.followUp ?? [])],
    latest: !transcript?.hasAfter,
  }), [transcript, turns, sessionControls]);
  const outbox = useOutbox(outboxArrivals);
  const pendingAsk = sessionControls?.value.pendingAsk ?? null;
  // GitSpace's own questions (a machine-attach approval, the project agent's batch of answers) have no ask call in the
  // transcript to attach to. Their prompts are plain text, one line per item. Inside a cloud workspace the card answers
  // and is dismissed through its workspace question (`questionId`).
  const standaloneAsk: AskBlock | null = pendingAsk?.source === 'gitspace' ? {
    id: pendingAsk.id, type: 'ask', toolCallId: pendingAsk.id, questionId: pendingAsk.id, status: 'pending',
    questions: pendingAsk.questions.map((question) => ({
      id: question.id, prompt: question.question, multiple: question.multi, written: question.written,
      ...(question.header ? { header: question.header } : {}),
      ...(question.recommended === null ? {} : { recommended: question.recommended }),
      options: question.options.map((option) => ({
        id: option.label, title: option.label,
        ...(option.description ? { description: option.description } : {}),
        ...(option.preview ? { preview: option.preview } : {}),
      })),
    })),
  } : null;
  const inactive = mainAgent?.controlsAvailable === false;
  const idle = !!workspace.closedAt || !mainAgent || mainAgent.state === 'closed' || inactive;
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const openingRef = useRef(false);
  const open = async (): Promise<void> => {
    if (openingRef.current || !onRetryAgent) return;
    openingRef.current = true;
    setOpening(true);
    setOpenError(null);
    try {
      await onRetryAgent();
    } catch (failure) { setOpenError(rpcErrorMessage(failure, 'Open workspace agent')); }
    finally { openingRef.current = false; setOpening(false); }
  };
  const [continuing, setContinuing] = useState(false);
  const [continueError, setContinueError] = useState<string | null>(null);
  const continueRun = async (): Promise<void> => {
    if (continuing || !onContinueAgent) return;
    setContinuing(true);
    setContinueError(null);
    try { await onContinueAgent(); } catch (failure) { setContinueError(rpcErrorMessage(failure, 'Continue')); } finally { setContinuing(false); }
  };
  const loginFailure = mainAgent?.failed && mainAgent.state !== 'running' && mainAgent.state !== 'retrying' ? mainAgent.errorMessage ?? '' : null;
  // Whoever may send a message here connects it in the card over the composer.
  const connects = !access && noteBar === undefined && onContinueAgent !== undefined, loginNeed = useLoginNeed(workspace.projectId, connects ? loginFailure : null) !== null;
  useToasts([
    history?.error ? { key: `transcript-history:${history.error}`, tone: 'error', persistent: true, message: `Transcript history could not be loaded: ${history.error}`, action: { label: 'Retry transcript', onClick: history.onRetry, pending: history.loading } } : null,
    !line && !loginNeed && (mainAgent?.errorMessage || mainAgent?.failed) ? {
      key: `agent-failure:${mainAgent.failureId ?? ''}:${mainAgent.errorMessage ?? ''}`, tone: 'error', persistent: true,
      message: `Agent failure: ${mainAgent.errorMessage ?? 'No failure reason was recorded for this session.'}${continueError ? ` · ${continueError}` : ''}`,
      action: mainAgent.failed && onContinueAgent && !running ? { label: 'Continue', onClick: () => void continueRun(), pending: continuing } : undefined,
    } : null,
    mainAgent?.retry ? { key: `model-retry:${mainAgent.retry.at}`, tone: 'warning', persistent: true, message: <RetryCountdown retry={mainAgent.retry} /> } : null,
    controlsError && !access ? { key: `session-controls:${controlsError}`, tone: 'error', persistent: true, message: controlsError, action: onRetryControls ? { label: 'Retry provider catalog and controls', onClick: onRetryControls, pending } : undefined } : null,
  ]);
  const idleTitle = workspace.closedAt
    ? (workspace.kind === 'project' ? 'Project archived' : 'Workspace archived')
    : mainAgent?.recovering ? 'Agent is recovering'
      : mainAgent?.failed ? 'Agent failed' : inactive ? 'Agent is inactive'
        : 'Agent unavailable';
  const idleDetail = workspace.closedAt
    ? 'Its agent is gone; the sessions and drive stay readable, and a ghost can answer from them. Restore this workspace from Projects to continue.'
    : mainAgent?.recovering ? 'Restoring the saved session. Prompts become available when recovery finishes.'
      : inactive ? 'Files and transcript are preserved. Retry when you are ready.' : 'This workspace has no available agent. Retry to continue.';
  const virtualTranscript = transcript !== undefined;
  // Chat semantics: open at the newest message and follow new content unless
  // the reader has scrolled up to look at something.
  const viewport = useRef<HTMLDivElement | null>(null);
  const composerOverlay = useRef<HTMLDivElement | null>(null);
  const [composerOverlayHeight, setComposerOverlayHeight] = useState(0);
  const onScreen = usePaneActive();
  useLayoutEffect(() => {
    const element = composerOverlay.current;
    if (!element || !onScreen) return;
    const measure = () => setComposerOverlayHeight(element.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [onScreen]);
  const following = useRef(true);
  const touchStartTop = useRef<number | null>(null);
  const onTranscriptScroll = useCallback(() => {
    const element = viewport.current;
    if (element) following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
  }, []);
  const onTranscriptTouchStart = useCallback(() => {
    touchStartTop.current = viewport.current?.scrollTop ?? null;
  }, []);
  const onTranscriptTouchEnd = useCallback(() => {
    const start = touchStartTop.current;
    touchStartTop.current = null;
    const element = viewport.current;
    if (!element || start === null) return;
    if (element.scrollTop !== start) onTranscriptScroll();
    else if (following.current) element.scrollTop = element.scrollHeight;
  }, [onTranscriptScroll]);
  const [scrollAreaRoot, setScrollAreaRoot] = useState<HTMLDivElement | null>(null);
  // Touch detection replaces the viewport after mount; bind to the actual node, not the workspace.
  const bindTranscriptViewport = useCallback((root: HTMLDivElement | null) => {
    setScrollAreaRoot(root);
    viewport.current?.removeEventListener('scroll', onTranscriptScroll);
    const element = root?.querySelector<HTMLDivElement>('[data-slot=scroll-area-viewport]') ?? null;
    viewport.current = virtualTranscript ? null : element;
    touchStartTop.current = null;
    if (!element || virtualTranscript) return;
    element.addEventListener('scroll', onTranscriptScroll, { passive: true });
    if (following.current) element.scrollTop = element.scrollHeight;
  }, [onTranscriptScroll, virtualTranscript]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!virtualTranscript && element && following.current && touchStartTop.current === null) element.scrollTop = element.scrollHeight;
  }, [turns, transport, outbox.messages, composerOverlayHeight, virtualTranscript]);
  // The question over the composer, the notes, and the composer or what stands in its place.
  const composing = <>
    {standaloneAsk && pendingAsk && sessionControls
      ? <div data-question={pendingAsk.id} className={`${shape.container} pointer-events-auto mb-2 flex max-h-[50dvh] flex-col gap-2 overflow-y-auto bg-surface-3 p-3 shadow-surface-3`}>
          {pendingAsk.links.length
            ? <nav aria-label="Review before answering" className="flex flex-wrap gap-3 text-caption">
                {pendingAsk.links.map((link) => <ResourceLink key={link.uri} href={link.uri} className="text-foreground underline underline-offset-2">{link.label}</ResourceLink>)}
              </nav>
            : null}
          <AskBlockView key={standaloneAsk.id} item={standaloneAsk} plainPrompt />
        </div>
      : null}
    {access ? null : <SignInCards workspaceId={workspace.id} terminal={null} />}
    {!connects ? null : <LoginCard projectId={workspace.projectId} projectName={workspace.projectName} failure={loginFailure} onContinue={() => void continueRun()} />}
    {notes}
    {access
      ? <>
          <p role="status" className={`${shape.container} pointer-events-auto mb-2 bg-surface-3 px-3 py-2 text-caption text-muted-foreground shadow-surface-1`}>{access.notice}</p>
          <div inert className="opacity-50"><Composer workspace={workspace} draft={draft} artifactUpload={artifactUpload} sessionCommand={sessionCommand} controls={sessionControls} providers={providers} skills={skills} running={running} onSend={onSend} pending={pending} recovering={mainAgent?.recovering} outbox={outbox} /></div>
        </>
      : idle
        ? <div className={`${shape.container} pointer-events-auto flex items-center gap-3 bg-surface-3 p-3 shadow-surface-3`}>
            <span className="text-muted-foreground">{workspace.closedAt ? <Archive width={16} height={16} strokeWidth={1.5} /> : <StatusDot color="orange" />}</span>
            <span className="min-w-0 flex-1">
              <span className="block text-body text-foreground">{idleTitle}</span>
              <span className="block text-caption text-muted-foreground">{idleDetail}</span>
            </span>
            {!workspace.closedAt ? <Button variant="secondary" size="compact" className="min-h-10" loading={opening || mainAgent?.recovering === true} disabled={opening || mainAgent?.recovering === true || !onRetryAgent} onClick={() => void open()} leadingIcon={glyph(RefreshCcw01)}>{mainAgent?.recovering ? 'Recovering…' : opening ? 'Retrying agent…' : 'Retry agent'}</Button>
              : ghostWorkspace ? <button type="button" onClick={() => summonGhost(ghostWorkspace)} className="ghost-ask inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-medium"><GhostGlyph size={14} />Ask a ghost</button> : null}
            {openError ? <p role="alert" className="text-caption text-destructive">{openError}</p> : null}
          </div>
        : <><UnfinishedComments artifactUpload={artifactUpload} /><MessageOrNote noteBar={noteBar} heldBy={heldBy} draft={draft}><Composer workspace={workspace} draft={draft} artifactUpload={artifactUpload} sessionCommand={sessionCommand} controls={sessionControls} providers={providers} skills={skills} running={running} onSend={onSend} pending={pending} recovering={mainAgent?.recovering} error={error} outbox={outbox} /></MessageOrNote></>}
  </>;
  // In a line every card and the composer have the line's width.
  if (line) return <div data-line-conversation={line} className="flex min-w-0 flex-col gap-5 [&_.max-w-\[520px\]]:max-w-none [&_.max-w-xl]:max-w-none">
    {access ? access.card : transcript ? <LastMessage history={transcript} running={mainAgent?.state === 'running' || mainAgent?.state === 'retrying'} tail={<OutgoingMessages outbox={outbox} />} /> : null}
    {line === 'answer' && mainAgent?.failed && !running ? <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-border px-3 py-2 text-body">
      <span className="min-w-0 flex-1 basis-60 text-foreground [overflow-wrap:anywhere]">{mainAgent.errorMessage ?? 'Its agent stopped, without saying why.'}{continueError ? <span className="block text-destructive">{continueError}</span> : null}</span>
      {onContinueAgent ? <Button variant="primary" size="compact" loading={continuing} disabled={continuing} onClick={() => void continueRun()}>Continue</Button> : null}
    </div> : null}
    {line === 'answer' ? <div data-line-composer="">{composing}</div> : null}
  </div>;
  return <div className="relative flex min-h-0 min-w-0 flex-1 flex-col" style={{ '--composer-overlay-height': `${composerOverlayHeight}px` } as CSSProperties}>
    <ScrollArea ref={bindTranscriptViewport} onTouchStartCapture={transcript ? undefined : onTranscriptTouchStart} onTouchEndCapture={transcript ? undefined : onTranscriptTouchEnd} onTouchCancelCapture={transcript ? undefined : onTranscriptTouchEnd} className="min-h-0 flex-1" viewportClassName="h-full">
      {access
        ? <div className="mx-auto flex w-full max-w-3xl flex-col items-center px-6 pb-[calc(var(--composer-overlay-height)+2rem)] pt-10">{access.card}</div>
        : transcript
          ? <VirtualTranscript history={transcript} transport={transport} tail={<OutgoingMessages outbox={outbox} />} />
          : <TurnTranscript turns={turns} transport={transport} tail={<OutgoingMessages outbox={outbox} />} payer={sessionControls?.value.payer ? <PayerLine payer={sessionControls.value.payer} providers={providers} /> : null} />}
    </ScrollArea>
    {!access ? <TranscriptTurnTimeline transcript={transcript} turns={turns} viewportContainer={scrollAreaRoot} /> : null}
    <div ref={composerOverlay} data-composer-overlay className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center px-6 pb-4">
      <div className="w-full max-w-xl">
        {composing}
        <BranchLine branch={workspace.branch} />
      </div>
    </div>
  </div>;
}

// ── Projects ──
/**
 * Create or import a project. A repository address goes through the "Connect repositories" step first: GitSpace reads
 * the remote's default branch and how it will reach it (`github.remoteAccess`), and only then creates. A private GitHub
 * repository the App does not cover creates once the App covers it (Check again) or the person picks the machine way in;
 * an SSH origin off GitHub creates with the machine way in. Once the first is checked, more repositories can be
 * connected, each one GitSpace Cloud reads itself; every workspace then holds each repository in its own folder
 * (`workspaceLayoutOf`). A project's repositories are fixed at creation.
 */
export function CreateProjectDialog({ open, onOpenChange, onSubmit, pending, error }: { open: boolean; onOpenChange(open: boolean): void; onSubmit(input: CreateProjectInput): Promise<void>; pending: boolean; error: string | null }) {
  const [extras, setExtras] = useState<readonly { url: string; defaultBranch: string | null }[]>([]);
  const [extraAddress, setExtraAddress] = useState('');
  const [extraError, setExtraError] = useState<string | null>(null);
  const [addingExtra, setAddingExtra] = useState(false);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [reach, setReach] = useState<{ address: string; value: GitHubRemoteReach } | null>(null);
  const [viaMachine, setViaMachine] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const typed = address.trim();
  // A check answers the address it was made for; editing the address asks for a new one.
  const checked = reach !== null && reach.address === typed ? reach.value : null;
  const branch = baseBranch.trim();
  const check = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const result = await rpcClient.github.remoteAccess({ url: typed });
      if (result.status === 'error') { setCheckError(rpcErrorMessage(result.error, 'Check repository')); return; }
      setReach({ address: typed, value: result.value });
      if (result.value.access.state === 'ready') setViaMachine(false);
      // The remote's default branch fills the field unless the person typed another branch.
      if (result.value.defaultBranch && (!branch || branch === reach?.value.defaultBranch)) setBaseBranch(result.value.defaultBranch);
    } catch (cause) { setCheckError(rpcErrorMessage(cause, 'Check repository')); }
    finally { setChecking(false); }
  };
  const reachable = checked !== null && (checked.access.state === 'ready' || checked.access.state === 'needs-machine' || checked.access.state === 'awaits-copy' || viaMachine);
  // Folders as every workspace will hold them: the first repository's included once others are connected.
  const layout = checked !== null && extras.length ? workspaceLayoutOf([checked, ...extras].map((entry, index) => ({ id: String(index), url: entry.url, path: '.' }))) : [];
  const addExtra = async () => {
    const typedExtra = extraAddress.trim();
    if (!typedExtra || addingExtra) return;
    setAddingExtra(true);
    setExtraError(null);
    try {
      const result = await rpcClient.github.remoteAccess({ url: typedExtra });
      if (result.status === 'error') { setExtraError(rpcErrorMessage(result.error, 'Check repository')); return; }
      const { url, defaultBranch, access } = result.value;
      if (url === checked?.url || extras.some((entry) => entry.url === url)) { setExtraError('This repository is already connected.'); return; }
      if (access.state !== 'ready') { setExtraError(`GitSpace Cloud can't read ${url}. A repository after the first must be public or covered by your GitHub App: copying one in through a machine works for a project's first repository only.`); return; }
      setExtras((current) => [...current, { url, defaultBranch }]);
      setExtraAddress('');
    } catch (cause) { setExtraError(rpcErrorMessage(cause, 'Check repository')); }
    finally { setAddingExtra(false); }
  };
  const canCreate = typed === '' || (reachable && branch !== '');
  const openGitHubSettings = () => {
    onOpenChange(false);
    navigateProductUrl(settingsUrl('github'));
  };
  return <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
    <DialogContent>
      <DialogHeader><DialogTitle>Create or import</DialogTitle><DialogDescription>Paste a repository address to import it, or leave it empty to create a new repository.</DialogDescription></DialogHeader>
      <form id="create-project-form" className="flex flex-col gap-4" onSubmit={(event) => {
        event.preventDefault();
        if (pending || checking) return;
        if (typed !== '' && checked === null) void check();
        else if (canCreate) void onSubmit({ name: name.trim(), baseBranch: branch || null, repositoryUrl: checked?.url ?? null, ...checked && extras.length ? { extraRepositoryUrls: extras.map((entry) => entry.url) } : {} });
      }}>
        <InputGroup>
          <InputField index={0} label="Project name" placeholder="My project" value={name} onChange={setName} required autoFocus />
          <InputField index={1} label="Repository address (optional)" placeholder="https://github.com/owner/repository" value={address} onChange={setAddress} error={checkError ?? undefined} />
          {typed === '' || checked !== null
            ? <InputField index={2} label={typed === '' ? 'Base branch (optional)' : 'Base branch'} placeholder={typed === '' ? 'main' : 'The branch to import'} value={baseBranch} onChange={setBaseBranch} required={typed !== ''} />
            : null}
        </InputGroup>
        {checked === null
          ? <p className="text-caption text-muted-foreground">Use the repository’s root URL, an SSH address, or owner/repository for GitHub. A .git suffix is optional. GitSpace checks how it reaches the repository and reads its default branch before creating the project.</p>
          : <>
            <RemoteReachPanel reach={checked} viaMachine={viaMachine} checking={checking} onCheckAgain={() => void check()} onUseMachine={() => setViaMachine(true)} onOpenSettings={openGitHubSettings}
              onInstall={async () => {
                const result = await rpcClient.github.install.start({});
                if (result.status === 'error') throw result.error;
                rememberGitHubInstall(null);
                return result.value.url;
              }} />
            {checked.defaultBranch === null && reachable ? <p className="text-caption text-muted-foreground">GitSpace can't read this repository's default branch. Enter the branch to import.</p> : null}
          </>}
        {checked !== null && reachable ? <section aria-label="More repositories" className="flex flex-col gap-2">
          <span className="text-caption font-medium text-muted-foreground">More repositories (optional) · fixed once the project is created</span>
          {extras.length ? <ul className="flex flex-col gap-1">
            {[checked, ...extras].map((entry, index) => <li key={entry.url} className="flex items-center gap-2 text-caption">
              <span className="min-w-0 flex-1 truncate"><span className="font-mono text-foreground">{layout[index]?.path}/</span> · <span className="font-mono">{entry.url}</span>{index === 0 ? ' · first' : entry.defaultBranch ? ` · ${entry.defaultBranch}` : null}</span>
              {index === 0 ? null : <Button variant="ghost" size="icon-compact" type="button" aria-label={`Remove ${entry.url}`} disabled={pending} onClick={() => setExtras((current) => current.filter((item) => item.url !== entry.url))}><XClose width={12} height={12} strokeWidth={1.5} /></Button>}
            </li>)}
          </ul> : <p className="text-caption text-muted-foreground">Connect another repository to put each one in its own folder of every workspace. Each must be public or covered by your GitHub App.</p>}
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1"><InputGroup><InputField index={0} label="Another repository address" placeholder="https://github.com/owner/repository" value={extraAddress} onChange={(value) => { setExtraAddress(value); setExtraError(null); }} error={extraError ?? undefined} /></InputGroup></div>
            <Button variant="secondary" type="button" loading={addingExtra} disabled={addingExtra || pending || extraAddress.trim() === ''} onClick={() => void addExtra()}>{addingExtra ? 'Checking…' : 'Connect'}</Button>
          </div>
        </section> : null}
        {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
      </form>
      <DialogFooter>
        <Button variant="secondary" type="button" disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button>
        {typed !== '' && checked === null
          ? <Button type="submit" form="create-project-form" variant="primary" loading={checking} disabled={checking}>{checking ? 'Checking repository…' : 'Check repository'}</Button>
          : <Button type="submit" form="create-project-form" variant="primary" loading={pending} disabled={pending || checking || !canCreate}>{pending ? 'Creating project…' : 'Create project'}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** Source kinds that name one repository's object; a workspace of several repositories cannot start from them. */
const SINGLE_REPOSITORY_SOURCES: Record<CreateWorkspaceInput['sourceKind'], boolean> = { base: false, branch: false, workspace: false, 'pull-request': true, tag: true, commit: true };

/** Parses comma/space-separated entry IDs and inclusive ranges like `12, 18-24` into `entries` tuples. */
function parseSelectedEntries(raw: string): Array<number | [number, number]> {
  const out: Array<number | [number, number]> = [];
  for (const token of raw.split(/[\s,]+/u).map((part) => part.trim()).filter(Boolean)) {
    const range = /^#?(\d+)\s*[-–]\s*#?(\d+)$/u.exec(token);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > 0 && end > 0) out.push([start, end]);
      continue;
    }
    const single = /^#?(\d+)$/u.exec(token);
    if (single) {
      const id = Number(single[1]);
      if (id > 0) out.push(id);
    }
  }
  return out;
}

/** The "New workspace" dialog: what the person wants, which is enough, and under "Extra" all else, with a line of what it
 * is while folded. Without a name of its own the workspace has one from their words, and a branch from its name. A
 * project of several repositories (`repositories`) gets a checklist of them, every one checked at first, each with the
 * folder `workspaceLayoutOf` gives it; the selection is sent as `repositories`. */
export function CreateWorkspaceDialog({ projectId, repositories = [], workspaces, initialPhase = 'plan', initialSourceKind = 'base', initialSourceRef = '', initialContextChoice = 'none', words, note, onOpenChange, onSubmit, pending, error }: { projectId: string | null; /** The project's repositories; a checklist shows when there are several. */ repositories?: ProjectLifecycleView['repositories']; workspaces: readonly WorkspacePickerItem[]; initialPhase?: WorkspaceView['phase']; initialSourceKind?: CreateWorkspaceInput['sourceKind']; initialSourceRef?: string; initialContextChoice?: 'none' | 'clone' | 'select'; /** What its name, branch and first prompt start as. */ words?: CreateWorkspaceLaunch['words']; /** A line under the title, such as where a ghost's draft goes. */ note?: string; onOpenChange(open: boolean): void; onSubmit(input: CreateWorkspaceInput): Promise<void>; pending: boolean; error: string | null }) {
  const [form, setForm] = useState<Record<'name' | 'branch' | 'sourceRef', string>>({ name: words?.name ?? '', branch: words?.branch ?? '', sourceRef: initialSourceRef });
  const [sourceKind, setSourceKind] = useState<CreateWorkspaceInput['sourceKind']>(initialSourceKind);
  const [phase, setPhase] = useState<WorkspaceView['phase']>(initialPhase);
  const [contextChoice, setContextChoice] = useState<'none' | 'clone' | 'select'>(initialContextChoice);
  const [entriesInput, setEntriesInput] = useState('');
  const [includeCompaction, setIncludeCompaction] = useState(true);
  const [initialPrompt, setInitialPrompt] = useState(words?.prompt ?? '');
  /** Whether they opened or closed the extras; null until they did. */
  const [extra, setExtra] = useState<boolean | null>(null);
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [chosen, setChosen] = useState<string[]>(() => repositories.map((entry) => entry.id));
  const checklist = repositories.length > 1;
  const selected = repositories.filter((entry) => chosen.includes(entry.id)).map((entry) => entry.id);
  const layout = checklist && selected.length ? workspaceLayoutOf(repositories, selected) : [];
  const several = selected.length > 1;
  const blockedSource = several && SINGLE_REPOSITORY_SOURCES[sourceKind];
  const set = (key: keyof typeof form) => (value: string) => setForm((current) => ({ ...current, [key]: value }));
  const candidates = workspaces.filter((workspace) => workspace.projectId === projectId && !workspace.closedAt);
  const source = sourceKind === 'workspace' ? candidates.find((workspace) => workspace.id === form.sourceRef || workspace.name === form.sourceRef) ?? null : null;
  const waitsOn = dependsOn.flatMap((id) => candidates.find((workspace) => workspace.id === id) ?? []);
  // Only the source workspace limits the phase: it becomes the stack parent, and a workspace is never ahead of its
  // parent. Waits-on is a planning label and never does.
  const ahead = source && source.phase != null && PHASES.indexOf(source.phase) < PHASES.indexOf(phase) ? source : null;
  const fits = ahead === null && (!checklist || selected.length > 0) && !blockedSource;
  const prompt = initialPrompt.trim(), name = form.name.trim() || nameFrom(prompt);
  const branch = form.branch.trim() || branchFrom(name, workspaces.flatMap((workspace) => workspace.projectId === projectId ? [workspace.branch] : []));
  const canCreate = !pending && fits && name !== '';
  // What was refused, or doesn't go together, is put right among the extras.
  const extras = !fits || (extra ?? error !== null);
  const start = sourceKind === 'base' ? 'from the base branch' : sourceKind === 'workspace' ? `on ${source?.name ?? 'another workspace'}` : `from ${sourceKind === 'pull-request' ? `#${form.sourceRef.replace(/^#/u, '')}` : form.sourceRef}`;
  const talk = sourceKind !== 'base' && sourceKind !== 'workspace' || contextChoice === 'none' ? [] : [`with ${contextChoice === 'clone' ? '' : 'parts of '}${sourceKind === 'base' ? 'the project agent’s' : 'its'} conversation`];
  const facts = [PHASE_LABEL[phase], start, ...talk, ...checklist ? [selected.length === repositories.length ? `${selected.length} repositories` : `${selected.length} of ${repositories.length} repositories`] : [], ...waitsOn.length ? [`waits on ${waitsOn.map((workspace) => workspace.name).join(', ')}`] : [], ...name ? [branch] : []];
  const singleSourceReason = 'Pull request, tag and commit sources name one repository’s object; with several repositories, start from the base branch, a branch or another workspace.';
  const create = (): void => {
    if (projectId === null || !canCreate) return;
    const parsedEntries = parseSelectedEntries(entriesInput);
    const context: CreateWorkspaceInput['context'] = talk.length === 0 ? undefined : contextChoice === 'clone' ? { mode: 'clone' } : { mode: 'select', ...(includeCompaction ? { compaction: true } : {}), ...(parsedEntries.length ? { entries: parsedEntries } : {}), ghostRef: true };
    void onSubmit({ projectId, name, branch, phase, sourceKind, sourceRef: sourceKind === 'base' ? '' : form.sourceRef, dependsOn: dependsOn.filter((id) => id !== source?.id), ...checklist ? { repositories: selected } : {}, ...context ? { context } : {}, ...prompt ? { prompt } : {} });
  };
  return <Dialog open={projectId !== null} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
    <DialogContent>
      <DialogHeader><DialogTitle>New workspace</DialogTitle><DialogDescription>Say what you want. An agent starts on it as soon as you create it.</DialogDescription></DialogHeader>
      {note ? <p role="note" className="text-caption text-muted-foreground">{note}</p> : null}
      <form id="create-workspace-form" className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); create(); }}>
        <textarea id="create-workspace-prompt" rows={4} autoFocus aria-label="What you want" placeholder="What do you want?" value={initialPrompt} onChange={(event) => setInitialPrompt(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); create(); } }}
          className="w-full resize-y rounded-[8px] border border-border bg-surface-1 px-3 py-2 text-body text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none" />
        <button type="button" aria-expanded={extras} aria-controls="create-workspace-extra" disabled={!fits} onClick={() => setExtra(!extras)} className="flex min-w-0 items-center gap-1.5 text-left text-caption text-muted-foreground hover:text-foreground">
          <ChevronDown width={13} height={13} strokeWidth={1.75} aria-hidden className={extras ? 'shrink-0' : 'shrink-0 -rotate-90'} />
          <span className="shrink-0 font-medium">Extra</span>
          {extras ? null : <span data-extra-facts="" className="min-w-0 truncate">{facts.join(' · ')}</span>}
        </button>
        {extras ? <div id="create-workspace-extra" className="flex flex-col gap-4">
        <InputGroup>
          <InputField index={0} label="Name" placeholder={name || 'What you call it'} value={form.name} onChange={set('name')} />
          <InputField index={1} label="Branch" placeholder={name ? branch : 'feature/my-change'} value={form.branch} onChange={set('branch')} />
          <InputField index={2} label="Source reference" placeholder="main, workspace id, PR number, tag, or SHA" value={form.sourceRef} onChange={set('sourceRef')} />
        </InputGroup>
        {prompt ? null : <p className="text-caption text-muted-foreground">With no words above, give it a name. It then waits for your first message.</p>}
        <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
          <Select value={sourceKind} onValueChange={(value) => setSourceKind(value as CreateWorkspaceInput['sourceKind'])}><SelectTrigger aria-label="Source" />{selectOptions([{ value: 'base', label: 'Base branch' }, { value: 'branch', label: 'Branch' }, { value: 'workspace', label: 'Workspace' }, { value: 'pull-request', label: 'Pull request', disabled: several }, { value: 'tag', label: 'Tag', disabled: several }, { value: 'commit', label: 'Commit', disabled: several }])}</Select>
          <Select value={phase} onValueChange={(value) => setPhase(value as WorkspaceView['phase'])}><SelectTrigger aria-label="Phase" />{selectOptions(PHASES.map((item) => ({ value: item, label: PHASE_LABEL[item] })))}</Select>
        </div>
        {several ? <p className={blockedSource ? 'text-caption text-destructive' : 'text-caption text-muted-foreground'}>{singleSourceReason}</p> : null}
        {checklist ? <section className="flex flex-col gap-2" aria-label="Repositories">
          <span className="text-caption font-medium text-muted-foreground">Repositories · checked out at creation, fixed after</span>
          {repositories.map((entry) => {
            const folder = layout.find((item) => item.repoId === entry.id)?.path;
            return <div key={entry.id} className="flex flex-col gap-0.5">
              <CheckboxGroup checkedIndices={new Set(folder ? [0] : [])}>
                <CheckboxItem index={0} label={entry.id} checked={folder !== undefined} onToggle={() => { if (!pending) setChosen((current) => current.includes(entry.id) ? current.filter((id) => id !== entry.id) : [...current, entry.id]); }} />
              </CheckboxGroup>
              <p className="pl-7 text-caption text-muted-foreground">{folder === undefined ? 'Not checked out' : folder === '.' ? 'At the workspace root' : <>In <span className="font-mono">{folder}/</span></>}{entry.url ? <> · <span className="font-mono">{entry.url}</span></> : null}</p>
            </div>;
          })}
          {selected.length ? null : <p className="text-caption text-destructive">Choose at least one repository.</p>}
        </section> : null}
        {sourceKind === 'workspace' ? <section className="flex flex-col gap-2">
          <span className="text-caption font-medium text-muted-foreground">{source ? <>Stacked on <strong className="text-foreground">{source.name}</strong> · <span className="font-mono">{source.branch}</span></> : 'Stacked on'}</span>
          {source ? null : <WorkspacePicker workspaces={candidates} onPick={set('sourceRef')} label="Pick the source workspace" placeholder="Search for the workspace to stack on" empty="No open workspaces to stack on." />}
        </section> : null}
        {sourceKind === 'workspace' || sourceKind === 'base' ? <section className="flex flex-col gap-2">
          <span className="text-caption font-medium text-muted-foreground">Conversation context{sourceKind === 'base' ? ' · from project agent' : ''}</span>
          <Select value={contextChoice} onValueChange={(value) => setContextChoice(value as 'none' | 'clone' | 'select')}>
            <SelectTrigger aria-label="Conversation context" />
            {selectOptions([
              { value: 'none', label: 'Blank (new conversation)' },
              { value: 'clone', label: sourceKind === 'workspace' ? 'Clone from last compaction (cache-warm)' : 'Clone from last compaction' },
              { value: 'select', label: 'Select transcript entries' },
            ])}
          </Select>
          {contextChoice === 'select' ? <div className="flex flex-col gap-2">
            <InputGroup>
              <InputField index={0} label="Transcript entries" placeholder="e.g. 12, 18-24" value={entriesInput} onChange={setEntriesInput} />
            </InputGroup>
            <CheckboxGroup checkedIndices={new Set(includeCompaction ? [0] : [])}>
              <CheckboxItem index={0} label="Include latest compaction summary" checked={includeCompaction} onToggle={() => setIncludeCompaction((current) => !current)} />
            </CheckboxGroup>
          </div> : null}
          <p className="text-caption text-muted-foreground">
            {contextChoice === 'clone'
              ? sourceKind === 'workspace'
                ? 'Copies the verbatim post-compaction prefix for a Turn-1 prompt-cache hit, with a ghost_ask pointer for earlier history.'
                : 'Copies the project agent’s verbatim post-compaction prefix, with a ghost_ask pointer for earlier history.'
              : contextChoice === 'select'
                ? `Copies the chosen transcript entries verbatim plus a ghost_ask pointer back to ${sourceKind === 'base' ? 'the project agent' : 'the source workspace'}.`
                : 'Starts with an empty conversation.'}
          </p>
        </section> : null}
        <section className="flex flex-col gap-2">
          <span className="flex flex-wrap items-center gap-1 text-caption font-medium text-muted-foreground">Waits on{waitsOn.length ? null : <span className="font-normal"> · nothing</span>}
            {waitsOn.map((dependency) => <span key={dependency.id} className="inline-flex items-center gap-0.5">
              <Badge variant="dot" size="compact" color="gray">{dependency.name}</Badge>
              <Button variant="ghost" size="icon-compact" type="button" aria-label={`Remove waits-on ${dependency.name}`} onClick={() => setDependsOn((current) => current.filter((id) => id !== dependency.id))}><XClose width={12} height={12} strokeWidth={1.5} /></Button>
            </span>)}
          </span>
          <WorkspacePicker workspaces={candidates} exclude={[...dependsOn, ...(source ? [source.id] : [])]} onPick={(id) => setDependsOn((current) => [...current, id])} label="Add a waits-on" placeholder="Search workspaces it waits on" limit={4} empty="No other open workspaces." />
        </section>
        </div> : null}
        {ahead ? <p className="text-caption text-destructive">{PHASE_LABEL[phase]} is ahead of {ahead.name} ({workspacePhaseLabel(ahead.phase)}), which it would be stacked on; a workspace is never in a later phase than its parent.</p> : null}
        {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
      </form>
      <DialogFooter>
        <Button variant="secondary" type="button" disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button type="submit" form="create-workspace-form" variant="primary" loading={pending} disabled={!canCreate}>{pending ? 'Creating workspace…' : 'Create workspace'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** The pane header's phase control: every phase, one the phase rule refuses disabled with why under it before you choose
 * it. A move reports in the stack pill with Undo; a refusal the server still makes shows there too. */
function PhaseControl({ projectName, workspace, workspaces, onSetPhase }: { projectName: string; workspace: WorkspaceView; workspaces: readonly WorkspaceView[]; onSetPhase: NonNullable<GitSpaceShellProps['onSetWorkspacePhase']> }) {
  const toast = useStackToast();
  const phasePermissionRefusal = useContext(PhasePermissionContext);
  const rule = (item: WorkspaceView) => ({ id: item.id, name: item.name, phase: item.phase, dependsOn: item.relations.dependsOn, relatedTo: item.relations.relatedTo, stackedOn: item.relations.stackedOn });
  const self = rule(workspace);
  const items = [self, ...workspaces.filter((item) => item.projectId === workspace.projectId && item.id !== workspace.id && !item.closedAt).map(rule)];
  const move = (next: WorkspaceView['phase']): void => {
    const previous = workspace.phase;
    void Promise.resolve(onSetPhase(workspace.id, next, previous)).then(
      () => toast.applied(`${workspace.name} moved to ${PHASE_LABEL[next]}`, async () => { await onSetPhase(workspace.id, previous, next); }),
      (failure: unknown) => toast.refused(failure, 'Change phase'),
    );
  };
  return <DropdownMenu>
    <DropdownTrigger render={<button type="button" aria-label="Workspace phase" className="inline-flex h-7 items-center gap-1 rounded-[8px] px-2 text-caption text-foreground hover:bg-hover">{PHASE_LABEL[workspace.phase]}<ChevronDown width={14} height={14} className="text-muted-foreground" /></button>} />
    <DropdownContent className="w-[240px]" align="center" sideOffset={4} checkedIndex={PHASES.indexOf(workspace.phase)}>
      <DropdownLabel>Phase · never ahead of its parent</DropdownLabel>
      <PhaseMenuItems phase={{ current: workspace.phase, refusal: (next) => phasePermissionRefusal(workspace.projectId, projectName, next) ?? phaseRefusal(items, self, next), onSet: move }} from={0} />
    </DropdownContent>
  </DropdownMenu>;
}


// ── Resize handles ──
function InspectorResizeHandle({ width, onWidth }: { width: number; onWidth: (width: number) => void }) {
  return <div className="inspector-resize-handle" role="separator" aria-label="Resize inspector" aria-orientation="vertical" tabIndex={0} onDoubleClick={() => onWidth(560)} onPointerDown={(event) => {
    const handle = event.currentTarget;
    const startX = event.clientX;
    const startWidth = width;
    const maxWidth = Math.max(340, Math.min(1200, (handle.parentElement?.getBoundingClientRect().width ?? window.innerWidth) - 420));
    handle.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent): void => onWidth(Math.min(maxWidth, Math.max(300, startWidth + startX - next.clientX)));
    const finish = (): void => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  }} onKeyDown={(event) => {
    if (event.key === 'ArrowLeft') onWidth(Math.min(1200, width + 20));
    if (event.key === 'ArrowRight') onWidth(Math.max(300, width - 20));
  }} />;
}

function TerminalResizeHandle({ height, onHeight }: { height: number; onHeight: (height: number) => void }) {
  return <div className="terminal-resize-handle" role="separator" aria-label="Resize terminal pane" aria-orientation="horizontal" tabIndex={0} onPointerDown={(event) => {
    const handle = event.currentTarget;
    const startY = event.clientY;
    const startHeight = height;
    const maxHeight = Math.max(220, (handle.parentElement?.getBoundingClientRect().height ?? 700) - 180);
    handle.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent): void => onHeight(Math.min(maxHeight, Math.max(180, startHeight + startY - next.clientY)));
    const finish = (): void => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  }} onKeyDown={(event) => {
    if (event.key === 'ArrowUp') onHeight(height + 20);
    if (event.key === 'ArrowDown') onHeight(Math.max(180, height - 20));
  }} />;
}

/** The Inspector's width this browser last chose. */
function storedInspectorWidth(): number {
  if (typeof window === 'undefined') return 560;
  const stored = Number(window.localStorage.getItem('gitspace:inspector-width'));
  return Number.isFinite(stored) && stored > 0 ? Math.min(1200, Math.max(300, stored)) : 560;
}

// ── Shell ──
/** The shell brings its own toast area when it is rendered outside the app's. */
export function GitSpaceShell(props: GitSpaceShellProps) {
  return <Toasts><StackToasts><Shell {...props} /></StackToasts></Toasts>;
}

function Shell({ project, projects, workspace, baseSpace, workspaces, mainAgent, turns, transcript, history, transport, runtimeSummary, machines = [], onSend, draft, artifactUpload, sessionCommand, resolveResourceFile, sessionControls, controlsError, onRetryControls, onRetryAgent, onContinueAgent, onSetWorkspacePhase, onUpdateBase, projectOperation, sendPending = false, sendError, onSelectWorkspace, onSelectProject, onArchiveWorkspace, onCreateProject, onCreateWorkspace, onOpenSettings, onNavigateView, terminals, skills, defaultInspectorOpen = false, renderInspector, renderClosedInspector, renderEnvironmentStatus, chatter, handle: handleMenu, strip, notes, noteBar, heldBy, providers, deployment, access }: GitSpaceShellProps) {
  const accountSidebar = useContext(AccountSidebarContext);
  const accountDirectory = useContext(AccountDirectoryContext);
  const openCreateWorkspace = useContext(OpenCreateWorkspaceContext);
  const part = useContext(LinePartContext);
  // The address bar's own requests: a capture (`?capture=<id>`, the extension's "Open in GitSpace") opens the Browser tab,
  // which plays it; one naming the Environment panel (`?panel=environment`, an MCP client's link to an approval waiting
  // there) opens its Environment tab, and one naming its mail (`?panel=mail`, the extension's link to a test person's)
  // its Mail tab.
  const onScreen = usePaneActive();
  const root = usePaneRoot();
  const link = usePaneLink();
  const linkedPanel = link?.get('panel'), linkedSection = link?.has('capture') ? 'browser' : linkedPanel === 'environment' || linkedPanel === 'review' || linkedPanel === 'mail' ? linkedPanel : undefined;
  // A window of one thing's own (`?show=`, the viewer's "Open in its own window"): the viewer covers it from the start.
  const [shownAlone] = useState(() => requestFromShowParam(link?.get(SHOW_PARAM) ?? null));
  const [inspectorOpen, setInspectorOpen] = useState(shownAlone !== null || linkedSection !== undefined || defaultInspectorOpen);
  /** The Inspector in the conversation's place, its tab strip on top; Escape or "Back to conversation" returns. */
  const [inspectorFull, setInspectorFull] = useState(false);
  /** What the Inspector's viewer shows, over the whole window; Escape or Back returns. */
  const [viewerWhole, setViewerWhole] = useState(shownAlone !== null);
  const viewerRoom = useMemo(() => ({ whole: viewerWhole, alone: shownAlone !== null, onWhole: setViewerWhole }), [viewerWhole, shownAlone]);
  const [inspectorSection, setInspectorSection] = useState<InspectorSection | undefined>(linkedSection);
  const openEnvironment = (): void => { setInspectorSection('environment'); setInspectorOpen(true); };
  /** Opens the Inspector at `section`, also when it showed that before. */
  const openSection = (section: InspectorSection): void => {
    // Cleared for a frame first: the Inspector follows its initial view when it changes.
    setInspectorSection(undefined);
    setInspectorOpen(true);
    requestAnimationFrame(() => setInspectorSection(section));
  };
  const shownSection = useRef(linkedSection);
  useEffect(() => {
    if (shownSection.current === linkedSection) return;
    shownSection.current = linkedSection;
    if (linkedSection) openSection(linkedSection);
  }, [linkedSection]);
  const [resourceRequest, setResourceRequest] = useState<{ spaceId: string; request: ViewRequest } | null>(shownAlone && { spaceId: workspace.id, request: shownAlone });
  const [guideSection, setGuideSection] = useState<{ spaceId: string; entity: string; serial: number } | null>(null);
  const [driveFocus, setDriveFocus] = useState<{ spaceId: string; anchor: CommentAnchor; serial: number } | null>(null);
  const [outsideTranscript, setOutsideTranscript] = useState<{ spaceId: string; traceId: string; serial: number } | null>(null);
  const [inspectorWidth, setInspectorWidth] = useState(storedInspectorWidth);
  usePaneReturn(() => setInspectorWidth(storedInspectorWidth()));
  const [terminalOpen, setTerminalOpen] = useState(false);
  useHoldReload(terminalOpen);
  const [requestedTerminal, setRequestedTerminal] = useState<{ spaceId: string; name: string } | null>(null);
  const [terminalHeight, setTerminalHeight] = useState(300);
  /** The new-workspace dialog's project and phase, and the ghost's draft its composer gets once it exists. */
  const [newWorkspaceFor, setNewWorkspaceFor] = useState<{ projectId: string; phase: WorkspaceView['phase']; sourceKind?: CreateWorkspaceInput['sourceKind']; sourceRef?: string; contextChoice?: 'none' | 'clone' | 'select'; draft?: string } | null>(null);
  const [newProject, setNewProject] = useState(false);
  const [createPending, setCreatePending] = useState(false);
  const createPendingRef = useRef(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const updateInspectorWidth = (width: number): void => {
    const next = Math.round(width);
    setInspectorWidth(next);
    window.localStorage.setItem('gitspace:inspector-width', String(next));
  };
  const navigate = (nextView: AppView): void => {
    onNavigateView?.(nextView);
    if (nextView !== 'agent') { setInspectorOpen(false); setInspectorFull(false); setTerminalOpen(false); }
  };
  const fallbackSummary = useMemo<SidebarSpaceSummary>(() => ({
    holder: workspace.holder,
    closedAt: workspace.closedAt,
    generation: workspace.generation,
    status: workspace.status,
    freshness: !project.connected ? 'stale' : !mainAgent || mainAgent.controlsAvailable === false ? 'unknown' : 'fresh',
    detail: !project.connected ? 'Connection unavailable' : mainAgent?.recovering ? 'Agent is recovering' : !mainAgent || mainAgent.controlsAvailable === false ? 'Agent unavailable' : null,
  }), [workspace, project.connected, mainAgent]);
  const directoryProject = accountDirectory?.directory[workspace.projectId];
  const selectedSummary = runtimeSummary ?? (accountDirectory
    ? (workspace.kind === 'project' ? directoryProject?.baseSummary : directoryProject?.workspaces.find((space) => space.id === workspace.id)?.summary)
      ?? { holder: { kind: 'unknown' as const }, closedAt: null, freshness: 'unknown' as const }
    : fallbackSummary);
  const record = directoryProject?.workspaces.find((space) => space.id === workspace.id)?.definition;
  // The base space shows its project's base branch against the origin; a workspace its own branch.
  const remote = workspace.kind === 'project' ? (accountDirectory?.projects ?? projects)?.find((item) => item.id === workspace.projectId)?.remote : record?.remote;
  // A workspace with an app chosen for it, and a pinned one, open with the Inspector, which shows the app first. Once, when it is entered:
  // closed, it stays closed, whatever is chosen meanwhile.
  useEffect(() => { if ((record?.opensWith || record?.pinned) && part === null) setInspectorOpen(true); }, [workspace.id, record !== undefined]);
  const sidebarProjects = useMemo<SidebarProject[]>(() => {
    if (accountSidebar) return [];
    const byProject = new Map<string, SidebarProject>((projects ?? []).map((item) => [item.id, { id: item.id, name: item.name, lifecycle: item.lifecycle, remote: item.remote, workspaces: [] }]));
    byProject.set(baseSpace.projectId, { ...byProject.get(baseSpace.projectId), id: baseSpace.projectId, name: baseSpace.projectName, base: baseSpace, ...(workspace.id === baseSpace.id ? { baseSummary: selectedSummary } : {}), workspaces: [] });
    for (const item of workspaces) {
      const entry: SidebarProject = byProject.get(item.projectId) ?? { id: item.projectId, name: item.projectName, workspaces: [] };
      entry.workspaces.push({ id: item.id, projectId: item.projectId, name: item.name, branch: item.branch, closedAt: item.closedAt, phase: item.phase, summary: (workspace.id === item.id ? selectedSummary : undefined) ?? item });
      byProject.set(item.projectId, entry);
    }
    // The pane's own listing carries its project's relations; it knows of no linked pull requests.
    const own = byProject.get(baseSpace.projectId);
    if (own) own.graph = { baseBranch: baseSpace.branch, relations: Object.fromEntries(workspaces.filter((item) => item.projectId === baseSpace.projectId).map((item) => [item.id, { ...item.relations, position: item.stack.position, aheadOfParent: item.stack.findings.find((finding) => finding.code === 'ahead-of-parent')?.message ?? null }])), pullRequests: {} };
    return [...byProject.values()];
  }, [accountSidebar, projects, baseSpace, workspaces, workspace.id, selectedSummary]);
  const projectGraph = useContext(ProjectGraphsContext)[workspace.projectId];
  const pullRequests = workspace.kind === 'workspace' ? projectGraph?.pullRequests?.[workspace.id] ?? [] : [];
  const referenceTargets = useMemo((): BlockReferenceTargets => {
    const repository = githubRepositoryOf(project.repository);
    return {
      projectId: workspace.projectId,
      workspaces: Object.fromEntries(workspaces.filter((item) => item.projectId === workspace.projectId).map((item) => [item.id, { name: item.name, color: workspaceStatusColor(item), label: workspaceStatusLabel(item) }])),
      pullRequests: Object.fromEntries(Object.values(projectGraph?.pullRequests ?? {}).flat().map((pr) => [pr.number, pr])),
      repositoryUrl: repository ? `https://github.com/${repository}` : null,
      openWorkspace: onSelectWorkspace ?? null,
      openProject: onSelectProject ?? null,
    };
  }, [project.repository, workspaces, workspace.projectId, projectGraph, onSelectWorkspace, onSelectProject]);
  const recovering = selectedSummary.detail === 'Agent is recovering';
  const inferenceState = useInference()?.state;
  const assignedProfileId = inferenceState?.assignments.find((entry) => entry.projectId === workspace.projectId)?.profileId;
  const profileChange = pendingProfileChange(sessionControls?.value.inference, inferenceState?.profiles.find((entry) => entry.id === assignedProfileId));

  const sidebar: AppSidebarProps = {
    view: 'agent',
    onView: navigate,
    selected: { projectId: workspace.projectId, workspaceId: workspace.kind === 'workspace' ? workspace.id : null },
    selectedSummary,
    projects: sidebarProjects,
    machines,
    onSelectProject,
    onSelectWorkspace: (target) => { onSelectWorkspace?.(target.id); navigate('agent'); },
    onArchive: onArchiveWorkspace,
    onNewWorkspace: onCreateWorkspace ? (projectId) => setNewWorkspaceFor({ projectId, phase: 'plan' }) : undefined,
    onNewProject: onCreateProject ? () => setNewProject(true) : undefined,
    onOpenSettings,
    deployment,
  };
  useLayoutEffect(() => { accountSidebar?.(sidebar); });
  useLayoutEffect(() => () => { accountSidebar?.(null); }, [accountSidebar]);
  // A section of the Review Guide, or the section of a Guide comment's entity: the Inspector finds the section among the
  // guide's, since a section id may itself contain `:`.
  const openGuideEntity = (entity: string): void => { setGuideSection((current) => ({ spaceId: workspace.id, entity, serial: (current?.serial ?? 0) + 1 })); setInspectorSection(undefined); setInspectorOpen(true); };
  const openOutsideTranscript = (traceId: string): void => { setOutsideTranscript((current) => ({ spaceId: workspace.id, traceId, serial: (current?.serial ?? 0) + 1 })); setInspectorSection(undefined); setInspectorOpen(true); };
  // A comment on the Goal opens the Goal tab: the Inspector follows its initial view when it changes, so it is cleared
  // for a frame first and a second link to the Goal opens it again. A comment on a file, of the drive or a repository,
  // opens the file.
  const openDocument = (anchor: CommentAnchor): void => {
    if (anchor.document.kind === 'guide') {
      const entity = anchorEntity(anchor);
      if (entity?.startsWith('section:') || entity?.startsWith('exhibit:')) openGuideEntity(entity);
      return;
    }
    if (anchor.document.kind === 'drive' || anchor.document.kind === 'repo') {
      setDriveFocus((current) => ({ spaceId: workspace.id, anchor, serial: (current?.serial ?? 0) + 1 }));
      setInspectorSection(undefined);
      setInspectorOpen(true);
      return;
    }
    setInspectorSection(undefined);
    setInspectorOpen(true);
    requestAnimationFrame(() => setInspectorSection('goal'));
  };
  // A ghost's citation or draft for this workspace: the transcript at the entry (once its first page loaded), the
  // Drive at the lines (in the version the ghost read), or the draft in the composer; an archived workspace's draft
  // opens a new workspace of the project, whose composer gets it.
  const ghostRequest = useGhostRequest(workspace.id, workspace.projectId);
  const transcriptReady = (transcript?.generation ?? null) !== null;
  useEffect(() => {
    if (!ghostRequest || !onScreen) return;
    if (ghostRequest.kind === 'entry') {
      if (!transcript || !transcriptReady) return;
      transcript.jumpToOrdinal(ghostRequest.ordinal);
    } else if (ghostRequest.kind === 'drive') {
      if (!renderInspector) return;
      setResourceRequest({ spaceId: workspace.id, request: { uri: ghostRequest.url, ...(ghostRequest.hash === null ? {} : { hash: ghostRequest.hash }) } });
      setInspectorSection(undefined);
      setInspectorOpen(true);
    } else if (ghostRequest.kind === 'create') {
      if (!onCreateWorkspace) return;
      setNewWorkspaceFor({ projectId: ghostRequest.projectId, phase: 'plan', draft: ghostRequest.text });
    } else {
      if (!draft) return;
      draft.onChange(draft.text.trim() ? `${draft.text.trimEnd()}\n\n${ghostRequest.text}` : ghostRequest.text);
      const composer = root().querySelector<HTMLElement>('[data-slot="input-message"]');
      composer?.querySelector('textarea')?.focus();
      composer?.classList.add('ghost-composer-flash');
      window.setTimeout(() => composer?.classList.remove('ghost-composer-flash'), 1600);
    }
    finishGhostRequest(ghostRequest.serial);
  }, [ghostRequest, onScreen, transcript, transcriptReady, draft, renderInspector, workspace.id, onCreateWorkspace]);
  // The workspace on screen as a ghost's session: its main conversation. Docking the ghosts folds the Inspector away;
  // it can be opened again beside them.
  const workspaceName = workspace.kind === 'workspace' ? workspace.name : workspace.projectName;
  const ghostHere = useMemo((): GhostSubject => ({ projectId: workspace.projectId, workspaceId: workspace.id, workspaceName, archived: workspace.closedAt !== null, conversationId: null, title: null, until: null }), [workspace.projectId, workspace.id, workspaceName, workspace.closedAt]);
  const ghostPlacement = useGhosts().placement;
  useEffect(() => { if (ghostPlacement === 'dock' && onScreen) { setInspectorOpen(false); setInspectorFull(false); } }, [ghostPlacement]);
  const workbench = useRef<HTMLDivElement>(null), inspectorPane = useRef<HTMLElement>(null);
  const cardRoom = useCardRoom(workbench, ghostPlacement === 'dock' && onScreen);
  // The entry a ghost's citation jumped to lights up, then settles.
  const flashRow = transcript?.navigation?.flash ? transcript.navigation.rowId : null;
  useEffect(() => {
    if (!flashRow) return;
    let row: Element | null = null;
    const frame = requestAnimationFrame(() => {
      row = root().querySelector(`[data-transcript-row="${CSS.escape(flashRow)}"]`);
      row?.classList.add('ghost-flash');
    });
    const timer = window.setTimeout(() => row?.classList.remove('ghost-flash'), 2600);
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer); row?.classList.remove('ghost-flash'); };
  }, [flashRow, transcript?.navigation]);
  // A link naming a question (`?question=<id>`, an MCP client's link to a card only a person decides) shows its card
  // once each time the address names it: an approval above the composer lights up; a card in the transcript is jumped to,
  // which lights its row.
  const linkedQuestion = link?.get('question') ?? null;
  const shownQuestion = useRef<string | null>(null);
  const questionCards = useContext(QuestionCardsContext);
  const pendingAskId = sessionControls?.value.pendingAsk?.id;
  useEffect(() => {
    if (!linkedQuestion) { shownQuestion.current = null; return; }
    if (shownQuestion.current === linkedQuestion) return;
    if (pendingAskId === linkedQuestion) {
      shownQuestion.current = linkedQuestion;
      const panel = root().querySelector<HTMLElement>(`[data-question="${CSS.escape(linkedQuestion)}"]`);
      panel?.scrollIntoView({ block: 'nearest' });
      panel?.classList.add('ghost-flash');
      window.setTimeout(() => panel?.classList.remove('ghost-flash'), 2600);
      return;
    }
    const question = questionCards?.questions.find((item) => item.id === linkedQuestion);
    if (!question || !transcript || !transcriptReady) return;
    // An ask or plan card names its question; a take-over, site, lifecycle approval, secure input or MCP request card is
    // its call's.
    const callId = question.takeover?.callId ?? question.site?.callId ?? question.lifecycle?.callId ?? question.secureInput?.callId ?? question.mcpElicitation?.callId;
    const row = transcript.rows.find(({ item }) => item.type === 'ask' ? item.questionId === question.id : item.type === 'tool-call' && item.toolCallId === callId);
    if (!row) return;
    shownQuestion.current = linkedQuestion;
    transcript.jumpToOrdinal(row.ordinal);
  }, [linkedQuestion, pendingAskId, questionCards, transcript, transcriptReady]);
  // A shared deep link to a specific message (`?entry=<ordinal>`) jumps the transcript to that point in time and flashes
  // it, once each time the address names it.
  const linkedEntry = link?.get('entry') ?? null;
  const shownEntry = useRef<string | null>(null);
  useEffect(() => {
    if (!linkedEntry) { shownEntry.current = null; return; }
    if (!transcript || !transcriptReady || shownEntry.current === linkedEntry) return;
    const parsed = Number(linkedEntry);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return;
    shownEntry.current = linkedEntry;
    transcript.jumpToOrdinal(parsed);
  }, [linkedEntry, transcript, transcriptReady]);
  // A link to a note on a file (`?note=<id>`, the notice that the agent answered it) opens the file there, once each time
  // the address names it.
  const linkedNote = link?.get('note') ?? null;
  const shownNote = useRef<string | null>(null);
  const workspaceNotes = useContext(WorkspaceNotes)?.notes;
  useEffect(() => {
    if (!linkedNote) { shownNote.current = null; return; }
    const anchor = workspaceNotes?.find((note) => note.noteId === linkedNote)?.anchor;
    if (shownNote.current === linkedNote || (anchor?.document.kind !== 'drive' && anchor?.document.kind !== 'repo')) return;
    shownNote.current = linkedNote;
    openDocument(anchor);
  }, [linkedNote, workspaceNotes]);
  const openResource = (request: ViewRequest): void => {
    const parsed = 'uri' in request ? parseResourceUri(request.uri) : null;
    if (parsed?.kind === 'workspace') {
      const targetProject = parsed.projectId ?? workspace.projectId;
      if (parsed.workspaceId === 'project' || parsed.workspaceId === targetProject) {
        if (onSelectProject) onSelectProject(targetProject);
        else selectInspection(targetProject, null);
      } else if (targetProject === workspace.projectId && onSelectWorkspace) {
        onSelectWorkspace(parsed.workspaceId);
      } else {
        selectInspection(targetProject, parsed.workspaceId);
      }
      return;
    }
    if (renderInspector) { setResourceRequest({ spaceId: workspace.id, request }); setInspectorSection(undefined); setInspectorOpen(true); }
  };
  /** Opens the closed Inspector there, without what it showed before; the keyboard goes along. */
  const openClosedInspector = (target: InspectorSection | ViewRequest): void => {
    setResourceRequest(null); setGuideSection(null); setDriveFocus(null); setOutsideTranscript(null);
    if (typeof target === 'string' || 'app' in target) { setInspectorSection(target); setInspectorOpen(true); } else openResource(target);
    requestAnimationFrame(() => inspectorPane.current?.focus());
  };
  const closeInspector = () => { setInspectorOpen(false); setInspectorFull(false); setViewerWhole(false); setInspectorSection(undefined); setResourceRequest(null); setGuideSection(null); setDriveFocus(null); setOutsideTranscript(null); };
  const canvas = <AgentCanvas key={workspace.id} workspace={workspace} mainAgent={mainAgent} sessionControls={sessionControls} controlsError={controlsError} onRetryControls={onRetryControls} onRetryAgent={onRetryAgent} onContinueAgent={onContinueAgent} turns={turns} transcript={transcript} history={history} transport={transport} onSend={onSend} draft={draft} artifactUpload={artifactUpload} sessionCommand={sessionCommand} pending={sendPending} error={sendError} providers={providers} skills={skills} access={access ? { card: access.card(openEnvironment), notice: access.notice } : undefined} notes={notes} noteBar={noteBar} heldBy={heldBy} line={part === 'message' ? 'answer' : part === 'review' ? 'read' : undefined} />;
  const inspector = () => renderInspector?.(closeInspector, inspectorSection, resourceRequest?.spaceId === workspace.id ? resourceRequest.request : undefined, (name) => { setRequestedTerminal({ spaceId: workspace.id, name }); setTerminalOpen(true); }, guideSection?.spaceId === workspace.id ? { entity: guideSection.entity, serial: guideSection.serial } : undefined, driveFocus?.spaceId === workspace.id ? { anchor: driveFocus.anchor, serial: driveFocus.serial } : undefined, outsideTranscript?.spaceId === workspace.id ? { traceId: outsideTranscript.traceId, serial: outsideTranscript.serial } : undefined);
  // In a line of the Inbox: the part that waits. What a link in it opens shows in a dialog over the page.
  const alone = (only: 'guide' | 'files' | 'environment') => <InspectorLayout.Provider value={{ full: false, onFull: () => {}, room: { whole: false, alone: false, onWhole: () => {} }, alone: only }}>{renderInspector?.(() => {}, only === 'environment' ? 'environment' : 'review', undefined, () => selectInspection(workspace.projectId, workspace.kind === 'workspace' ? workspace.id : null))}</InspectorLayout.Provider>;
  const line = part === null ? null : <div data-line-part={part} className="flex min-w-0 flex-col gap-5">
    {part === 'environment' ? alone('environment') : <>
      <ReviewNavigation.Provider value={null}><div className="overflow-hidden rounded-xl border border-border empty:hidden">{strip}</div></ReviewNavigation.Provider>
      {part === 'message' ? canvas : <LineReview spaceId={workspace.id} generation={workspace.generation} pull={pullRequests.find(({ state }) => state === 'open')} onSay={noteBar === undefined && onSend ? async (text, comments) => { await onSend(text, undefined, undefined, undefined, comments); } : null} guide={() => alone('guide')} message={canvas} changes={() => alone('files')} />}
    </>}
    {inspectorOpen && renderInspector ? <Dialog open onOpenChange={(open) => { if (!open) closeInspector(); }}><DialogContent className="flex h-[88dvh] w-[min(1100px,94vw)] max-w-none flex-col overflow-hidden p-0">
      <DialogTitle className="sr-only">{workspaceName}</DialogTitle>
      <InspectorLayout.Provider value={{ full: false, onFull: () => {}, room: { whole: false, alone: false, onWhole: () => {} } }}>{inspector()}</InspectorLayout.Provider>
    </DialogContent></Dialog> : null}
  </div>;
  const content = <GhostWorkspace.Provider value={ghostHere}><BlockReferences.Provider value={referenceTargets}><ResourceFiles.Provider value={resolveResourceFile ?? null}><ResourceNavigation.Provider value={renderInspector || onSelectWorkspace || onSelectProject ? openResource : null}><GuideSectionNavigation.Provider value={renderInspector ? (id: string) => openGuideEntity(`section:${id}`) : null}><DocumentNavigation.Provider value={renderInspector ? openDocument : null}><OutsideJournalOpenContext.Provider value={renderInspector ? openOutsideTranscript : null}>
    {part ? line : <div data-workspace-panel className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <SidebarInsetTopbar className="pr-3">
        <nav aria-label="Location" className="flex flex-[1_0_auto] items-center gap-2 text-body">
          {/* A phone has room for one name before the bar's buttons: the workspace's. */}
          <span className={`max-w-48 truncate text-muted-foreground ${workspace.kind === 'workspace' ? 'max-sm:hidden' : ''}`} title={workspace.projectName}>{workspace.projectName}</span>
          {workspace.kind === 'workspace' ? <><span className="text-muted-foreground max-sm:hidden">·</span><span className="max-w-80 truncate font-semibold text-foreground" title={workspace.name}>{workspace.name}</span></> : null}
          <StatusBadge color={workspaceStatusColor(selectedSummary)} label={recovering ? 'Recovering agent…' : workspaceStatusLabel(selectedSummary)} />
          {handleMenu}
          {history?.saved ? <SavedCopyIndicator loading={history.loading} /> : null}
          {workspace.kind === 'workspace' && projectGraph?.pullRequests ? pullRequests.length ? <PrChips pulls={pullRequests} full /> : <span className="text-caption text-muted-foreground">no PR</span> : null}
        </nav>
        <div className="flex shrink-0 items-center gap-1">
            {renderEnvironmentStatus?.(openEnvironment, (name) => { setRequestedTerminal({ spaceId: workspace.id, name }); setTerminalOpen(true); })}
            {profileChange ? <span className="px-2 text-caption text-muted-foreground">{profileChange}</span> : null}
            {workspace.kind === 'project' ? projectOperation : null}
            {remote?.behind ? <BehindOrigin branch={workspace.branch} kind={workspace.kind} checkedAt={remote.checkedAt} onUpdate={workspace.kind === 'project' ? onUpdateBase : undefined} /> : null}
            {workspace.kind === 'workspace' && onSetWorkspacePhase ? <PhaseControl projectName={project.name} workspace={workspace} workspaces={workspaces} onSetPhase={onSetWorkspacePhase} /> : null}
            {sessionControls?.value.context ? <Tooltip content={`${Math.round(sessionControls.value.context.tokens).toLocaleString()} of ${Math.round(sessionControls.value.context.contextWindow).toLocaleString()} tokens`} side="bottom"><span className="tabular-nums px-2 text-caption text-muted-foreground">{Math.round(sessionControls.value.context.percent)}%</span></Tooltip> : null}
        </div>
        {/* Pinned to the bar's end: when the bar scrolls sideways on a narrow screen these stay in view, labels hidden. */}
        {/* On the inset's own surface, so it shows no slab of its own; where the bar scrolls under it, a short fade. */}
        <div className="sticky right-0 z-10 flex shrink-0 items-center gap-1 bg-surface-2 before:pointer-events-none before:absolute before:inset-y-0 before:-left-6 before:w-6 before:bg-gradient-to-r before:from-transparent before:to-surface-2 max-sm:pl-1">
            {workspace.kind === 'workspace' ? <WorkspaceHeaderStarButton workspaceId={workspace.id} workspaceName={workspaceName} /> : null}
            {(openCreateWorkspace || onCreateWorkspace) && workspace.projectId ? <Tooltip content={workspace.kind === 'workspace' ? `Fork ${workspace.name} with its conversation context` : `Start a workspace off ${workspace.branch} with context from the project agent`} side="bottom">
              <button type="button" aria-label="Fork workspace" onClick={() => {
                const launch: CreateWorkspaceLaunch = workspace.kind === 'workspace'
                  ? { projectId: workspace.projectId!, phase: workspace.phase ?? 'plan', sourceKind: 'workspace', sourceRef: workspace.id, contextChoice: 'clone' }
                  : { projectId: workspace.projectId!, phase: 'plan', sourceKind: 'base', sourceRef: '', contextChoice: 'clone' };
                if (openCreateWorkspace) openCreateWorkspace(launch);
                else setNewWorkspaceFor({ ...launch, phase: launch.phase ?? 'plan' });
              }}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-hover hover:text-foreground max-sm:px-2"><GitBranch01 width={14} height={14} strokeWidth={1.5} /><span className="max-sm:sr-only">Fork</span></button>
            </Tooltip> : null}
            <Tooltip content={`Ask a ghost about ${workspaceName} · reads, changes nothing`} side="bottom">
              <button type="button" aria-label="Ask a ghost" onClick={() => summonGhost(ghostHere)}
                className="ghost-ask inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition-colors max-sm:px-2"><GhostGlyph size={14} /><span className="max-sm:sr-only">Ask a ghost</span></button>
            </Tooltip>
            {chatter}
            {terminals ? <Tooltip content="Terminals" side="bottom"><Button variant="ghost" size="icon-compact" aria-label="Open terminals" aria-pressed={terminalOpen} onClick={() => setTerminalOpen((value) => !value)}><Terminal width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
            {renderInspector ? <InspectorButton open={inspectorOpen} alone={!inspectorOpen && !cardRoom} onOpenAt={openClosedInspector} onToggle={() => { if (inspectorOpen && inspectorFull) setInspectorFull(false); else setInspectorOpen((value) => !value); }} /> : null}
        </div>
      </SidebarInsetTopbar>
      <ReviewNavigation.Provider value={renderInspector ? () => openSection('review') : null}>{strip}</ReviewNavigation.Provider>

      <div className="workspace-workbench" data-terminal-open={terminalOpen && !!terminals || undefined} style={{ '--inspector-width': `${inspectorWidth}px`, '--terminal-height': `${terminalHeight}px` } as CSSProperties}>
            <div ref={workbench} className="workspace-content" data-inspector-full={inspectorOpen && inspectorFull && !!renderInspector || undefined} data-viewer-whole={inspectorOpen && viewerWhole && !!renderInspector || undefined}>
              <div className="conversation-stage">
                <GhostMainTranscript.Provider value={true}>{canvas}</GhostMainTranscript.Provider>
              </div>
              {renderClosedInspector?.(cardRoom && !inspectorOpen, openClosedInspector)}
              {inspectorOpen && renderInspector ? <InspectorResizeHandle width={inspectorWidth} onWidth={updateInspectorWidth} /> : null}
              {/* Opaque in every state: on narrow viewports the pane overlays the conversation, so a transparent loading or error state would still swallow its clicks. */}
              {inspectorOpen && renderInspector ? <aside ref={inspectorPane} tabIndex={-1} className="inspector-pane flex min-w-0 flex-col bg-surface-2 outline-none" aria-label="Inspector"><InspectorLayout.Provider value={{ full: inspectorFull, onFull: setInspectorFull, room: viewerRoom }}>{inspector()}</InspectorLayout.Provider></aside> : null}
              {ghostPlacement === 'dock' && onScreen ? <GhostDock here={ghostHere} /> : null}
            </div>
            {terminalOpen && terminals ? <><TerminalResizeHandle height={terminalHeight} onHeight={setTerminalHeight} /><section className="min-h-0 min-w-0 overflow-hidden"><WorkspaceTerminals key={terminals.spaceId} {...terminals} requestedName={requestedTerminal?.spaceId === workspace.id ? requestedTerminal.name : terminals.requestedName} onAttachMachine={renderInspector ? openEnvironment : undefined} onClose={() => setTerminalOpen(false)} /></section></> : null}
          </div>
    </div>}
    {onCreateProject ? <CreateProjectDialog open={newProject} onOpenChange={(open) => { setNewProject(open); if (!open) setCreateError(null); }} pending={createPending} error={newProject ? createError : null} onSubmit={async (input) => {
      if (createPendingRef.current) return;
      createPendingRef.current = true;
      setCreatePending(true);
      setCreateError(null);
      try { await onCreateProject(input); setNewProject(false); } catch (failure) { setCreateError(rpcErrorMessage(failure, 'Create project')); } finally { createPendingRef.current = false; setCreatePending(false); }
    }} /> : null}
    {onCreateWorkspace ? <CreateWorkspaceDialog key={newWorkspaceFor ? `${newWorkspaceFor.projectId}:${newWorkspaceFor.phase}:${newWorkspaceFor.sourceKind ?? 'base'}:${newWorkspaceFor.sourceRef ?? ''}:${newWorkspaceFor.contextChoice ?? 'none'}` : 'closed'} projectId={newWorkspaceFor?.projectId ?? null} repositories={projects?.find((item) => item.id === newWorkspaceFor?.projectId)?.repositories} initialPhase={newWorkspaceFor?.phase} initialSourceKind={newWorkspaceFor?.sourceKind} initialSourceRef={newWorkspaceFor?.sourceRef} initialContextChoice={newWorkspaceFor?.contextChoice} {...newWorkspaceFor?.draft ? { note: 'The ghost’s draft goes into the new workspace’s composer; nothing is sent until you send it.' } : {}} workspaces={workspaces.map((item) => item.id === workspace.id ? { ...item, ...selectedSummary } : item)} onOpenChange={(open) => { if (!open) { setNewWorkspaceFor(null); setCreateError(null); } }} pending={createPending} error={createError} onSubmit={async (input) => {
      if (createPendingRef.current) return;
      createPendingRef.current = true;
      setCreatePending(true);
      setCreateError(null);
      try {
        const created = await onCreateWorkspace(input);
        if (newWorkspaceFor?.draft && typeof created === 'string') composeInWorkspace(created, newWorkspaceFor.draft);
        setNewWorkspaceFor(null);
      } catch (failure) { setCreateError(rpcErrorMessage(failure, 'Create workspace')); } finally { createPendingRef.current = false; setCreatePending(false); }
    }} /> : null}
  </OutsideJournalOpenContext.Provider></DocumentNavigation.Provider></GuideSectionNavigation.Provider></ResourceNavigation.Provider></ResourceFiles.Provider></BlockReferences.Provider></GhostWorkspace.Provider>;
  return accountSidebar ? content : <SidebarProvider className="gitspace-shell" persist={false} width="19rem"><AppSidebar {...sidebar} /><SidebarInset className="overflow-hidden">{content}</SidebarInset></SidebarProvider>;
}

function WorkspaceHeaderStarButton({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const { isStarred, toggleStar } = usePersonalStars();
  const starred = isStarred(workspaceId);
  return <Tooltip content={starred ? `Remove star from ${workspaceName}` : `Star ${workspaceName}`} side="bottom">
    <Button
      variant="ghost"
      size="icon-compact"
      aria-label={starred ? `Remove star from ${workspaceName}` : `Star ${workspaceName}`}
      aria-pressed={starred}
      onClick={() => toggleStar(workspaceId)}
      className={starred ? 'text-amber-500' : undefined}
    >
      <Star01 width={15} height={15} strokeWidth={1.75} className={starred ? 'fill-amber-400 text-amber-500' : undefined} />
    </Button>
  </Tooltip>;
}
