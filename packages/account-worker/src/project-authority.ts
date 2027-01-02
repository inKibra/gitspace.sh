import { accountObject } from './account-objects.js';
import { Result } from 'better-result';
import { baseRewriteSchema, cloudProjectSummarySchema, cloudWorkspaceDefinitionSchema, DEVICE_SOCKET_PROTOCOL, GITSPACE_SOURCE_BRANCH, GITSPACE_SOURCE_PROJECT_ROLE, GITSPACE_SOURCE_REPOSITORY, hostedServicePointerSchema, hostedServiceUrlKind, isGitSpaceSourceRepository, NO_BASE_REWRITE, normalizeRemoteRepositoryUrl, ORIGIN_CHECK_INTERVAL_MS, originCheckIntervalSchema, projectRepositories, remoteBranchStateSchema, RPC_DEVICE_HEADER, socketProtocolProof, type BaseRewrite, type GitSpaceSourceProvenance, type HostedServicePointer, type OriginCheckInterval, type ProjectRepository, type RemoteBranchState } from '@gitspace/protocol';
import { workspaceLayoutOf, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { OriginNeedsMachineError } from './origin-access.js';
import { holdOriginHead, readOriginHeads } from './project-remote.js';
import { runQueuedOperation } from './cloud-workspace-lifecycle.js';
import { AgentHealthStateSchema, SessionActivitySchema } from '@gitspace/protocol-agent';
import type {
  ArtifactCopyRecord,
  ArtifactShareRecord,
  CanonicalArtifactScope,
  CanonicalArtifactPromotion,
  CanonicalSession,
  CloudProjectOperation,
  CloudProjectSummary,
  CloudWorkspaceDefinition,
  HostedServiceRoute,
  McpConnection,
  ProjectEvent,
  ProjectMcpGrant,
  ProjectLifecycle,
  WorkspaceLifecycle,
  ProjectOperationState,
} from '@gitspace/protocol';
import type { ExportedEnvironment, ExportedLogs, SharedEnvironment, SharedEnvironmentChange } from './space-environment.js';
import { ArtifactsCodeStore, artifactsProjectRepository, artifactsWorkspaceRepository, isSupportedBranchName } from '@gitspace/runtime-workspace-do';
import { LifecycleMutationSchema, LifecycleStateSchema, missingSecret, type LifecycleState } from '@gitspace/protocol-environment';
import { LiveChanges } from './live-changes.js';
import { accountLiveKey, liveClientMessageSchema, liveKeyId, liveNoticeSchema, MAX_LIVE_SUBSCRIPTIONS, type LiveKey, type LiveNotice, type LiveNoticeMessage } from '@gitspace/protocol/live-notice';
import { notifyBrowsers } from './live-notices.js';
import { AccountDirectoryProjection, DirectoryPublisher, directoryPublicationSchema, type DirectoryPublication } from './account-directory.js';
import { accountDirectorySlices, workspacePictureSchema, workspaceStatusRowSchema, type AccountDirectoryMessage, type AccountDirectorySnapshot, type JoinableProject, type WorkspacePicture, type WorkspacePull, type WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import { sliceCeiling, type SliceCeiling } from '@gitspace/protocol/mcp-slice';
import { ACCOUNT_ROLES, DEFAULT_PROJECT_ROLES, HANDLE_REQUEST_TTL_MS, isProjectAction, seesMachine, whyAccount, whyMembers, type AccountAction, type AccountRole, type ProjectAction, type ProjectRole } from '@gitspace/protocol/teams';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import type { HandleRequest, PersonPresence, ProjectRoleView, WorkspaceHandle, WorkspaceWaits } from '@gitspace/protocol/rpc-contract';
import { streamCursorSchema } from '@gitspace/protocol-sync';
import { activeAccount, accountAccessResponse, accountStatus } from './account-access.js';
import { DEVICE_AUTHORITY_UNAVAILABLE, deviceAuthority, withDeviceAuthority } from './device-authority.js';
import { StackRestackSchema, WAITING_TITLE_MAX, WorkspaceDomainError, WorkspaceGoalHeadSchema, WorkspacePlanStepSchema, WorkspaceRelationsSchema, WorkspaceReportSchema, WorkspaceWaitingSchema, archiveRestack, disbandStack, emptyRelations, emptyWaiting, emptyWorkspaceStatus, leaveStack, leaveStackRefusal, normalizeRelations, openStackMembers, resolveWorkspaceRelations, stackBelow, type PhaseCarrier, type RestackItem, type StackMove, type StackRestack, type WorkspaceFailure, type GitLfsKept, type GitLfsSnapshot, type GitLfsObject, type GitLfsConfirmedObject, type WorkspaceGoalHead, type WorkspacePhase, type WorkspacePlanStep, type WorkspaceRelations, type WorkspaceRelationsInput, type WorkspaceReport, type WorkspaceWaiting } from '@gitspace/protocol-workspace';
import { GitLfsRetention, type RetainedLfsSnapshot } from './git-lfs-retention.js';
import { ProjectSites, type SiteAsk, type SiteDecision, type StoredSite } from './project-sites.js';
import { ProjectTestPeople, type StoredTestPeople } from './project-test-people.js';
import type { TestPeopleChange } from '@gitspace/protocol/test-people';
import { closeShellsOnLeave } from './secret-shell.js';
import { notifyMachines } from './machine-notices.js';
import { repositoriesVisibility } from './service-shares.js';
import { confirmCloudOrigin } from './git-lfs-origin.js';
import { gitLfsObjectKey } from './git-lfs-store.js';
import { tenantStore } from './tenant-store.js';
import { behindOrigin, projectCopyFrom } from './cloud-stack-status.js';
import { GUIDE_SHARE_MAX_BYTES, guideShareRecordSchema, type GuideShareRecord } from './guide-shares.js';
import { AutomationRunRecordSchema, automationRunView, utcDay, type AutomationRunRecord } from './project-automations.js';
import type { AutomationProjectSummary, AutomationRunView } from '@gitspace/protocol/automations-contract';
import type { BoardRow } from '@gitspace/protocol/board-watch';
import { BoardWatches, type BoardAutomation, type WaitCaller, type WaitReply, type WaitRequest } from './board-watches.js';
import { z } from 'zod';
import { WorkspaceJournalLinesSchema, type WorkspaceJournalLine } from '@gitspace/protocol-runtime';
import { BudgetedDurableObject } from './storage-quarantine.js';
import type { MovePolicy } from './object-move.js';
import { acrossRelease } from './release-worker.js';
import { ReviewSummarySchema, type ReviewSummary } from './workspace-review.js';
import type { WorkspaceServiceUrl } from './workspace-service-urls.js';
import { EMPTY_ENVIRONMENT_SNAPSHOT, EnvironmentImportSchema, EnvironmentImportStateSchema, EnvironmentRevisionSchema, EnvironmentSnapshotSchema, changedSections, proposalStale, rebase, snapshotError, type EnvironmentRevision, type EnvironmentRevisionsView, type EnvironmentSnapshot, type EnvironmentVariants } from '@gitspace/protocol/environment-revisions';
import type { EnvironmentImportRead } from './environment-import.js';
import { WorkspaceWordsKept, type SearchWords } from './workspace-search.js';

const LfsRecheckSchema = z.object({ after: z.number(), cursor: z.string() });
const RemoteHeadsSchema = z.array(z.object({ branch: z.string().min(1).max(512), head: remoteBranchStateSchema.shape.head })).max(1_000);
/** A change to a project's `BaseRewrite`: the fields it sets. */
const BaseRewritePatchSchema = baseRewriteSchema.omit({ version: true }).partial();
export type BaseRewritePatch = z.input<typeof BaseRewritePatchSchema>;
/** Origin-tracking columns on `project`, `workspaces` and `user_projects`; null until the branch is first checked.
 * `remote_read_here`: `remote.held`. */
const REMOTE_COLUMNS: Record<string, string> = { remote_head: 'TEXT', remote_checked_at: 'TEXT', remote_behind: 'INTEGER', remote_copy_from: 'TEXT', remote_read_here: 'INTEGER' };
/** Times the commits of one head of the origin's base branch are fetched, and how long after a failure. */
const ORIGIN_FETCH_ATTEMPTS = 3, ORIGIN_FETCH_RETRY_MS = 10 * 60_000;
/** Lifecycles after which a workspace's (or a project's) machine checkouts are no longer needed. */
const RETIRED_LIFECYCLES: Record<Extract<ProjectLifecycle, 'archived' | 'deleting'>, true> = { archived: true, deleting: true };

/** One-time: adds the origin-tracking columns a table created before tracking lacks. */
function addRemoteColumns(storage: DurableObjectStorage, table: 'project' | 'workspaces' | 'user_projects'): void {
  const present = new Set(storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(column => column.name));
  for (const [name, type] of Object.entries(REMOTE_COLUMNS)) if (!present.has(name)) storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
}

interface RemoteColumns {
  remote_head: string | null;
  remote_checked_at: string | null;
  remote_behind: number | null;
  remote_copy_from: string | null;
  remote_read_here: number | null;
}

function remoteState(row: RemoteColumns): RemoteBranchState | null {
  return row.remote_checked_at === null ? null : {
    head: row.remote_head, checkedAt: row.remote_checked_at, behind: row.remote_behind === 1,
    ...(row.remote_copy_from ? { copyFrom: row.remote_copy_from } : {}), ...(row.remote_read_here === 1 ? { held: true } : {}),
  };
}


/** The admitted device and generation; any change to that grant ends the socket. The principal and its account role
 * decide which projects the socket sees; version 2 attachments lack them and close with 1012, so the tab reconnects. */
const directorySocketAttachmentSchema = z.object({
  version: z.number(),
  userId: z.string(),
  deviceId: z.string(),
  generation: z.number(),
  principalId: z.string().optional(),
  accountRole: z.enum(ACCOUNT_ROLES).optional(),
  /** Hashes of the live keys this tab watches (`liveKeyHash`). */
  live: z.array(z.number()).default([]),
  /** When the socket opened: its person has been online since their earliest open socket. Absent on sockets opened
   * before presence existed. */
  connectedAt: z.number().optional(),
  /** The workspace the tab reports it shows (`presence` messages); null on a page without one. */
  where: z.string().nullable().default(null),
});
type DirectorySocketAttachment = z.infer<typeof directorySocketAttachmentSchema>;
const DIRECTORY_ATTACHMENT_VERSION = 3;
/** How long a new holder waits for the workspace to note who held it before. */
const HAND_NOTED_MS = 2_000;
/** A device's directory socket records the device's last use in the vault at most this often (TEAMS-DESIGN question 22). */
const LAST_USE_INTERVAL_MS = 5 * 60_000;

function directoryAttachment(socket: WebSocket): DirectorySocketAttachment | null {
  const parsed = directorySocketAttachmentSchema.safeParse(socket.deserializeAttachment());
  return parsed.success ? parsed.data : null;
}

/** Who a current directory socket reads as; null for a socket admitted under an earlier attachment version. */
function socketViewer(socket: WebSocket): ProjectViewer | null {
  const attachment = directoryAttachment(socket);
  if (attachment?.version !== DIRECTORY_ATTACHMENT_VERSION || attachment.principalId === undefined || attachment.accountRole === undefined) return null;
  return { principalId: attachment.principalId, accountRole: attachment.accountRole };
}

/** Who reads the project index for a request: the principal the device acts as, and that principal's account role.
 * System paths (repair, machines, automations) read as the account itself, its owner, who sees every project. */
export interface ProjectViewer {
  principalId: string;
  accountRole: AccountRole;
}

/** A project role as it crosses an object boundary: its actions as a list, since a set does not. */
export type ProjectRoleRecord = Omit<ProjectRole, 'allowed'> & { allowed: ProjectAction[] };
/** A principal's standing in one project: its role there and the project's name, or why it has none. An Owner is Lead
 * in every project. A Member is not told that a project they are not in exists; an Admin, who sees every project's
 * name, is told they are not in it. */
export type ProjectAccess = { status: 'member'; project: string; role: ProjectRoleRecord } | { status: 'refused'; reason: string };
/** An automation that waits for a decision since `by`, who turned it on, left (`principalId`). */
const PausedForLeaverSchema = z.object({ automationId: z.string(), name: z.string(), principalId: z.string(), by: z.string() });
export type PausedForLeaver = z.infer<typeof PausedForLeaverSchema>;
/** A project someone is in, with their role there and what it allows. */
export interface ViewerProject { id: string; name: string; roleId: string; allowed: ProjectAction[] }
/** One membership row of a project, with its role's name. `source`: whether GitHub gives the role and changes it, and who
 * set the place by hand (`followGitHub`). */
export interface ProjectMembership { principalId: string; roleId: string; role: string; joinedVia: 'direct' | 'join'; addedBy: string; addedAt: string; source: { follows: boolean; by: string | null } }
const PROJECT_NOT_IN_ACCOUNT = 'Project does not belong to this team';

/** A directory project's `viewerRole`, as sent. */
interface DirectoryRole { id: string; name: string; allowed: ProjectAction[] }
const LEAD_ROLE: DirectoryRole = { id: DEFAULT_PROJECT_ROLES.lead.id, name: DEFAULT_PROJECT_ROLES.lead.name, allowed: [...DEFAULT_PROJECT_ROLES.lead.allowed] };
const DEFAULT_ROLES: ReadonlyMap<string, ProjectRole> = new Map(Object.values(DEFAULT_PROJECT_ROLES).map((role) => [role.id, role]));
const HandleViaSchema = z.enum(['claim', 'takeover', 'assign', 'accept', 'created']);

/** What one group of directory sockets sees. `projects`: the project ids shown, each with its viewer's role there; null
 * for every project, as Lead (an Owner). `machines`: whose machines it sees (`seesMachine`); null for every machine.
 * `key` names the group: sockets whose people see the same projects in the same roles, and the same machines, share
 * their slices. */
interface DirectoryView {
  key: string;
  projects: ReadonlyMap<string, DirectoryRole> | null;
  machines: ProjectViewer | null;
  joinable: JoinableProject[] | null;
}
const OWNER_VIEW: DirectoryView = { key: 'owner', projects: null, machines: null, joinable: null };

/** The directory as one view shows it, each project with the viewer's role, and the machines its viewer sees. */
function visibleDirectory(directory: AccountDirectorySnapshot, view: DirectoryView): AccountDirectorySnapshot {
  const shown = view.projects;
  const machineViewer = view.machines;
  if (shown === null) return { ...directory, projects: directory.projects.map((project) => ({ ...project, viewerRole: LEAD_ROLE })) };
  return {
    projects: directory.projects.flatMap((project) => {
      const viewerRole = shown.get(project.id);
      return viewerRole ? [{ ...project, viewerRole }] : [];
    }),
    workspaces: directory.workspaces.filter((workspace) => shown.has(workspace.projectId)),
    placements: directory.placements.filter((placement) => shown.has(placement.projectId)),
    machines: machineViewer === null ? directory.machines : directory.machines.filter((machine) => seesMachine(machineViewer, machine.owner)),
    projectRevisions: Object.fromEntries(Object.entries(directory.projectRevisions).filter(([projectId]) => shown.has(projectId))),
    operations: directory.operations.filter((operation) => shown.has(operation.projectId)),
    ...(view.joinable ? { joinable: view.joinable } : {}),
  };
}

/** FNV-1a of a live key. A socket attachment holds 2 KiB: 128 hashes fit where 128 keys would not. A collision costs
 * one needless refetch. */
function liveKeyHash(key: LiveKey): number {
  const id = liveKeyId(key);
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index++) hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193) >>> 0;
  return hash;
}

interface ProjectIndexRow extends Record<string, SqlStorageValue>, RemoteColumns {
  project_id: string;
  name: string;
  lifecycle: ProjectLifecycle;
  repository_reference: string | null;
  base_branch: string;
  revision: number;
  archived_at: string | null;
  updated_at: string;
  role: typeof GITSPACE_SOURCE_PROJECT_ROLE | null;
  source_json: string | null;
  /** A project of several repositories: its `ProjectRepository` list as JSON, recorded at creation; null for one. */
  repositories_json: string | null;
  /** The base branch against an origin that rewrites it (`BaseRewrite`) as JSON; null until something was recorded. */
  base_rewrite_json: string | null;
}

interface WorkspaceRow extends Record<string, SqlStorageValue>, RemoteColumns {
  workspace_id: string;
  project_id: string;
  kind: CloudWorkspaceDefinition['kind'];
  name: string;
  branch: string;
  phase: CloudWorkspaceDefinition['phase'];
  source_kind: CloudWorkspaceDefinition['sourceKind'];
  source_ref: string;
  source_commit: string | null;
  lifecycle: CloudWorkspaceDefinition['lifecycle'];
  goal_id: string | null;
  revision: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  /** `CloudWorkspaceDefinition.repositories` as JSON; null in rows recorded before the list, which read as its default. */
  repositories_json: string | null;
  opens_with: string | null;
  pinned: string | null;
}

interface OperationRow extends Record<string, SqlStorageValue> {
  operation_id: string;
  project_id: string;
  workspace_id: string | null;
  kind: string;
  state: ProjectOperationState;
  steps_json: string;
  error: string | null;
  /** The request a background operation runs with (JSON); null for one a request ran itself. */
  input_json: string | null;
  summary: string | null;
  dismissed_at: string | null;
  /** What it changed in the stacks (`StackRestack` JSON); null for none recorded. */
  restack_json: string | null;
  stays: string | null;
  revision: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface CanonicalSessionRow extends Record<string, SqlStorageValue> {
  session_id: string;
  workspace_id: string;
  omp_session_id: string;
  machine_id: string | null;
  state: CanonicalSession['state'];
  session_object_key: string | null;
  session_object_hash: CanonicalSession['sessionObjectHash'];
  session_format_version: string | null;
  activity_json: string;
  health_json: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

interface ArtifactScopeRow extends Record<string, SqlStorageValue> {
  scope_id: string;
  workspace_id: string;
  generation: number;
  manifest_hash: CanonicalArtifactScope['manifestHash'];
  updated_at: string;
}

interface ArtifactScopeHistoryRow extends Record<string, SqlStorageValue> {
  generation: number;
  manifest_hash: CanonicalArtifactScope['manifestHash'];
  committed_at: string;
}

/** The generation of a drive scope that was current at a point in time (`ProjectAuthorityDO.artifactScopeAt`):
 * `scope.updatedAt` is when that generation was committed. `historyStartsAt` is set when the time is before the
 * scope's recorded history, whose oldest generation `scope` then is. */
export interface ArtifactScopeAt { scope: CanonicalArtifactScope; historyStartsAt: string | null }

interface ArtifactPromotionRow extends Record<string, SqlStorageValue> {
  operation_id: string;
  source_workspace_id: string;
  source_generation: number;
  expected_base_generation: number;
  committed_base_generation: number | null;
  paths_json: string;
  state: CanonicalArtifactPromotion['state'];
  updated_at: string;
}

interface HostedRouteRow extends Record<string, SqlStorageValue> {
  hostname: string;
  workspace_id: string;
  service_name: string;
  source: HostedServiceRoute['source'];
  machine_id: string;
  ingress: string;
  port_name: string;
  port: number;
  generation: number;
  lease_expires_at: string;
  health: HostedServiceRoute['health'];
  updated_at: string;
}

interface ProjectEventRow extends Record<string, SqlStorageValue> {
  offset: number;
  event_id: string;
  scope: ProjectEvent['scope'];
  entity: string;
  entity_id: string;
  revision: number;
  operation: ProjectEvent['operation'];
  payload_json: string;
  created_at: string;
}

interface GuideShareRow extends Record<string, SqlStorageValue> {
  record_json: string;
  state_json: string | null;
}

/** A stored share with its guide's workspace state, which `guide_share_states` keeps apart from its record. */
function guideShareOf(row: GuideShareRow): GuideShareRecord {
  const record = guideShareRecordSchema.parse(JSON.parse(row.record_json));
  return row.state_json === null ? record : guideShareRecordSchema.parse({ ...record, guide: { ...record.guide, state: JSON.parse(row.state_json) } });
}

interface ProjectMcpGrantRow extends Record<string, SqlStorageValue> {
  project_id: string;
  connection_id: string;
  enabled: number;
  project_space_enabled: number;
  workspaces_enabled: number;
  revision: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}
/** A person's own connection, turned on or off here by them (`own_mcp_grants`). */
interface OwnMcpGrantRow extends Record<string, SqlStorageValue> {
  principal_id: string;
  connection_id: string;
  project_space_enabled: number;
  workspaces_enabled: number;
  revision: number;
  created_at: string;
  updated_at: string;
}
/** What turns connections on in a project: its own grants, and what people set for their own connections (`createdBy`). */
export interface ConnectionGrants { readonly project: readonly ProjectMcpGrant[]; readonly own: readonly ProjectMcpGrant[] }
/** The grant that decides for `connection`. A person's own follows what they set for it here; one they never set, the
 * project's grant of the same id, as every own connection did before people could set theirs. */
export function connectionGrant({ project, own }: ConnectionGrants, connection: Pick<McpConnection, 'id' | 'principalId' | 'scope'>): ProjectMcpGrant | undefined {
  const set = connection.scope === 'personal' ? own.find((grant) => grant.connectionId === connection.id && grant.createdBy === connection.principalId) : undefined;
  return set ?? project.find((grant) => grant.connectionId === connection.id);
}

export class ProjectMcpGrantNotFoundError extends Error {
  constructor(readonly connectionId: string) {
    super(`Project MCP grant for ${connectionId} does not exist`);
    this.name = 'ProjectMcpGrantNotFoundError';
  }
}

export class ProjectMcpGrantRevisionConflictError extends Error {
  constructor(readonly connectionId: string, readonly expected: number, readonly actual: number) {
    super(`Project MCP grant ${connectionId} revision conflict: expected ${expected}, actual ${actual}`);
    this.name = 'ProjectMcpGrantRevisionConflictError';
  }
}

function projectSummary(row: ProjectIndexRow): CloudProjectSummary {
  // The first entry's address and base branch are the project's own columns, which `setRepository` and `setBaseBranch` move.
  const stored = row.repositories_json ? cloudProjectSummarySchema.shape.repositories.parse(JSON.parse(row.repositories_json)) : undefined;
  return {
    id: row.project_id,
    name: row.name,
    lifecycle: row.lifecycle,
    repositoryReference: row.repository_reference,
    baseBranch: row.base_branch,
    role: row.role ?? null,
    source: row.source_json ? JSON.parse(row.source_json) as GitSpaceSourceProvenance : null,
    revision: row.revision,
    remote: remoteState(row),
    ...row.base_rewrite_json ? { rewrite: baseRewriteSchema.parse(JSON.parse(row.base_rewrite_json)) } : {},
    repositories: stored?.map((entry, index) => index === 0 ? { ...entry, url: row.repository_reference, baseBranch: row.base_branch } : entry)
      ?? projectRepositories({ repositoryReference: row.repository_reference, baseBranch: row.base_branch }),
    archivedAt: row.archived_at,
    updatedAt: row.updated_at,
  };
}

function workspaceDefinition(row: WorkspaceRow): CloudWorkspaceDefinition {
  return {
    id: row.workspace_id,
    projectId: row.project_id,
    kind: row.kind,
    name: row.name,
    branch: row.branch,
    phase: row.phase,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    sourceCommit: row.source_commit ?? null,
    lifecycle: row.lifecycle,
    goalId: row.goal_id,
    revision: row.revision,
    remote: remoteState(row),
    repositories: workspaceRepositories(row.repositories_json ? { repositories: cloudWorkspaceDefinitionSchema.shape.repositories.parse(JSON.parse(row.repositories_json)) } : {}),
    ...(row.opens_with ? { opensWith: row.opens_with } : {}),
    ...(row.pinned ? { pinned: true } : {}),
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function projectOperation(row: OperationRow): CloudProjectOperation {
  return {
    id: row.operation_id,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    state: row.state,
    steps: JSON.parse(row.steps_json) as CloudProjectOperation['steps'],
    error: row.error,
    summary: row.summary,
    dismissedAt: row.dismissed_at,
    restack: row.restack_json === null ? null : StackRestackSchema.parse(JSON.parse(row.restack_json)),
    stays: row.stays,
    revision: row.revision,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function artifactScope(row: ArtifactScopeRow): CanonicalArtifactScope {
  return {
    id: row.scope_id,
    workspaceId: row.workspace_id,
    generation: row.generation,
    manifestHash: row.manifest_hash,
    updatedAt: row.updated_at,
  };
}

function artifactPromotion(row: ArtifactPromotionRow): CanonicalArtifactPromotion {
  return {
    id: row.operation_id,
    sourceWorkspaceId: row.source_workspace_id,
    sourceGeneration: row.source_generation,
    expectedBaseGeneration: row.expected_base_generation,
    committedBaseGeneration: row.committed_base_generation,
    paths: JSON.parse(row.paths_json) as string[],
    state: row.state,
    updatedAt: row.updated_at,
  };
}

function hostedRoute(row: HostedRouteRow): HostedServiceRoute {
  return {
    hostname: row.hostname,
    workspaceId: row.workspace_id,
    serviceName: row.service_name,
    source: row.source,
    machineId: row.machine_id,
    ingress: row.ingress,
    portName: row.port_name,
    port: row.port,
    generation: row.generation,
    leaseExpiresAt: row.lease_expires_at,
    health: row.health,
    updatedAt: row.updated_at,
  };
}

function canonicalSession(row: CanonicalSessionRow): CanonicalSession {
  return {
    id: row.session_id,
    workspaceId: row.workspace_id,
    ompSessionId: row.omp_session_id,
    machineId: row.machine_id,
    state: row.state,
    sessionObjectKey: row.session_object_key,
    sessionObjectHash: row.session_object_hash,
    sessionFormatVersion: row.session_format_version,
    activity: SessionActivitySchema.parse(JSON.parse(row.activity_json)),
    health: AgentHealthStateSchema.parse(JSON.parse(row.health_json)),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function projectMcpGrant(row: ProjectMcpGrantRow): ProjectMcpGrant {
  return {
    projectId: row.project_id,
    connectionId: row.connection_id,
    enabled: row.enabled === 1,
    projectSpaceEnabled: row.project_space_enabled === 1,
    workspacesEnabled: row.workspaces_enabled === 1,
    revision: row.revision,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface EnvironmentRevisionRow extends Record<string, SqlStorageValue> {
  n: number; state: string; base_n: number | null; snapshot_json: string; summary: string; by_principal: string; via: string | null; at: number;
  source: string; decided_by: string | null; decided_at: number | null; decline_reason: string | null; import_json: string | null;
}

function environmentRevisionOf(row: EnvironmentRevisionRow): EnvironmentRevision {
  return EnvironmentRevisionSchema.parse({
    n: row.n, state: row.state, baseN: row.base_n, snapshot: JSON.parse(row.snapshot_json), summary: row.summary, by: row.by_principal, via: row.via, at: row.at,
    source: row.source, decidedBy: row.decided_by, decidedAt: row.decided_at, declineReason: row.decline_reason,
    imported: row.import_json === null ? null : EnvironmentImportSchema.parse(JSON.parse(row.import_json)),
  });
}

/** The Environment's one state row. Not `environment_state`: older project objects still hold a per-workspace table of
 * that name, which `exportEnvironment` reads until the workspace objects have taken it. */
export const ENVIRONMENT_REVISION_STATE = 'environment_revision_state';

/** Retires the repository's lifecycle scripts once, at the first revision saved or approved, unless the import's
 * proposal is still open: deciding that proposal comes first (ENVIRONMENT-DESIGN §9). */
const RETIRE_LIFECYCLE = `UPDATE ${ENVIRONMENT_REVISION_STATE} SET lifecycle_retired_at=? WHERE id=1 AND lifecycle_retired_at IS NULL AND import_state<>'proposed'`;

/** A revision write's result: the revision it wrote, or why it wrote nothing. */
export type EnvironmentRevisionChange = { revision: EnvironmentRevision } | { refused: string };

/** `snapshot` when it is valid and may be saved or proposed over `current` (`snapshotError`), else why not. A snapshot
 * without `variants` (a page from before variants, or the import) keeps `current`'s; an empty `variants` clears them. */
function checkedSnapshot(snapshot: EnvironmentSnapshot, current: EnvironmentRevision | null): { snapshot: EnvironmentSnapshot } | { refused: string } {
  const kept = snapshot.variants === undefined && current?.snapshot.variants ? { ...snapshot, variants: current.snapshot.variants } : snapshot;
  const parsed = EnvironmentSnapshotSchema.safeParse(kept);
  if (!parsed.success) return { refused: parsed.error.issues[0]?.message ?? 'The Environment snapshot is not valid' };
  const problem = snapshotError(parsed.data, current?.snapshot ?? null);
  return problem === null ? { snapshot: parsed.data } : { refused: problem };
}

/** LEGACY (2026-11-23): a workspace still on the previous release sends what its main conversation waits on as
 * `waitingOn` instead of the `waiting` list, for the minutes its object serves the old code, and rows stored before held
 * that shape (rewritten once, in the directory's constructor). Either reads as a one-item list. Remove the send's
 * `waitingOn` with the next release. */
const LegacyWaitingOnSchema = z.object({ kind: z.enum(['ask', 'approval']), prompt: z.string(), characters: z.number().int().nonnegative().optional() }).nullable();
function legacyWaiting(waitingOn: z.infer<typeof LegacyWaitingOnSchema>): WorkspaceWaiting {
  if (!waitingOn) return emptyWaiting;
  const item = { key: 'waiting-on', since: null, title: waitingOn.prompt.slice(0, WAITING_TITLE_MAX), characters: waitingOn.characters ?? waitingOn.prompt.length, conversation: { id: 'main', agent: null }, choices: [] };
  return { items: [waitingOn.kind === 'approval' ? { kind: 'approval', ...item } : { kind: 'ask', ...item }], more: 0 };
}

/** One workspace's status as it sends it: the row (with its last-message preview and its open items), its main plan's
 * step, its main agent's latest message, and the snapshot cursor that orders its sends. */
export type WorkspaceStatusSend = Omit<z.input<typeof workspaceStatusRowSchema>, 'goal'> & { planStep?: WorkspacePlanStep | null; lastReply: WorkspaceReport['lastReply']; lastReplySource?: WorkspaceReport['lastReplySource']; cursor: number; waitingOn?: z.input<typeof LegacyWaitingOnSchema> };

export class UserProjectIndexDO extends BudgetedDurableObject {
  private readonly directory: AccountDirectoryProjection;
  private hydration: Promise<void> | null = null;
  private committing = false;
  private readonly socketDeliveries = new WeakMap<WebSocket, Promise<void>>();
  /** What waits for the board and starts on it: looked at whenever a row of it changes. */
  private readonly watches: BoardWatches;
  /** What a search of workspaces looks in. */
  private readonly words: WorkspaceWordsKept;
  /** The service URLs people share, and where the directory says each machine is reached. */
  protected override movePolicy(): MovePolicy { return { addresses: { service_sharers: ['hostname'], directory_sources: ['value_json'] } }; }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.directory = new AccountDirectoryProjection(ctx.storage);
    this.words = new WorkspaceWordsKept(ctx, env);
    this.watches = new BoardWatches(ctx, env, () => {
      const directory = this.directory.snapshot(this.list());
      const rows = this.statusRows();
      return (viewer) => {
        const view = this.directoryView(viewer);
        const shown = view.projects;
        return { directory: visibleDirectory(directory, view), rows: shown === null ? rows : rows.filter((row) => shown.has(row.projectId)) };
      };
    });
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS user_projects(
          project_id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          lifecycle TEXT NOT NULL,
          repository_reference TEXT,
          base_branch TEXT NOT NULL,
          revision INTEGER NOT NULL,
          archived_at TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workspace_projects(
          workspace_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS workspace_projects_project ON workspace_projects(project_id);
        CREATE TABLE IF NOT EXISTS deleted_projects(project_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS environment_values(name TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS workspace_statuses(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,summary TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS workspace_statuses_project ON workspace_statuses(project_id);
        CREATE TABLE IF NOT EXISTS project_site_lists(project_id TEXT PRIMARY KEY,sites_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS automation_summaries(project_id TEXT PRIMARY KEY,total INTEGER NOT NULL,on_count INTEGER NOT NULL,proposed INTEGER NOT NULL,working INTEGER NOT NULL,queued INTEGER NOT NULL,failed_today INTEGER NOT NULL,failed_day INTEGER NOT NULL,runs_json TEXT NOT NULL);
        -- Who is in each project, and as which project role. Owners have no rows: they are Lead in every project. A
        -- project with no rows is seen by Owners alone. follows_github: GitHub gave the role and changes it (added later).
        CREATE TABLE IF NOT EXISTS project_members(project_id TEXT NOT NULL,principal_id TEXT NOT NULL,role_id TEXT NOT NULL,joined_via TEXT NOT NULL CHECK(joined_via IN ('direct','join')),added_by TEXT NOT NULL,added_at TEXT NOT NULL,PRIMARY KEY(project_id,principal_id));
        CREATE INDEX IF NOT EXISTS project_members_principal ON project_members(principal_id);
        -- Who last set someone's place in a project by hand, being out of it included: GitHub leaves that place alone.
        CREATE TABLE IF NOT EXISTS hand_set_roles(project_id TEXT NOT NULL,principal_id TEXT NOT NULL,set_by TEXT NOT NULL,set_at INTEGER NOT NULL,PRIMARY KEY(project_id,principal_id));
        -- Edited default roles and custom roles; an unedited default role has no row (DEFAULT_PROJECT_ROLES), and Lead,
        -- which is fixed, never has one.
        CREATE TABLE IF NOT EXISTS project_roles(role_id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL,custom INTEGER NOT NULL,allowed_json TEXT NOT NULL);
        -- Who holds each workspace's handle (TEAMS-DESIGN §6): a principal, never a device (Q-H18). A workspace with no
        -- rows is free. \`via\`: how they came to hold it; \`by\`: who gave it, null when they took it.
        CREATE TABLE IF NOT EXISTS workspace_handles(workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,principal_id TEXT NOT NULL,since INTEGER NOT NULL,via TEXT NOT NULL CHECK(via IN ('claim','takeover','assign','accept','created')),by TEXT,PRIMARY KEY(workspace_id,principal_id));
        CREATE INDEX IF NOT EXISTS workspace_handles_principal ON workspace_handles(principal_id);
        -- Requests for a workspace's handle (Q-H8, Q-H9). An open request past expires_at reads as expired; none is
        -- rewritten when it lapses. \`mode\`: what an accepting holder chose.
        CREATE TABLE IF NOT EXISTS handle_requests(request_id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,requester TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('open','accepted','declined','cancelled')),decided_by TEXT,decided_at INTEGER,mode TEXT CHECK(mode IN ('add','hand-over')));
        CREATE INDEX IF NOT EXISTS handle_requests_workspace ON handle_requests(workspace_id,state);
        -- Workspaces whose holder was seeded when the handle was first enforced on them (Q-H1); one row each, so a
        -- workspace is seeded once even when no one was given it.
        CREATE TABLE IF NOT EXISTS handle_seeds(workspace_id TEXT PRIMARY KEY,seeded_at INTEGER NOT NULL);
      `);
      for (const column of ['role TEXT', 'source_json TEXT', 'repositories_json TEXT', 'base_rewrite_json TEXT']) {
        try { this.ctx.storage.sql.exec(`ALTER TABLE user_projects ADD COLUMN ${column}`); }
        catch (error) { if (!(error instanceof Error) || !/duplicate column name/u.test(error.message)) throw error; }
      }
      for (const column of ['waiting_json TEXT', 'since TEXT', 'last_reply TEXT', 'status_cursor INTEGER', 'last_reply_source TEXT', 'preview TEXT', 'plan_step_json TEXT', 'asked_json TEXT', 'work_json TEXT']) {
        try { this.ctx.storage.sql.exec(`ALTER TABLE workspace_statuses ADD COLUMN ${column}`); }
        catch (error) { if (!(error instanceof Error) || !/duplicate column name/u.test(error.message)) throw error; }
      }
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_journals(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,journal_json TEXT NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_goals(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,goal_json TEXT NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_guides(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,title TEXT NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_pictures(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,picture_json TEXT NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_pulls(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,pulls_json TEXT NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_stars(principal_id TEXT NOT NULL, workspace_id TEXT NOT NULL, starred_at INTEGER NOT NULL, PRIMARY KEY(principal_id, workspace_id))');
      this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS workspace_stars_principal ON workspace_stars(principal_id, starred_at DESC)');
      // Workspaces somebody put off in their own Board: until a time (null: none), or until the row's `since` is another.
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_later(principal_id TEXT NOT NULL,workspace_id TEXT NOT NULL,until INTEGER,since TEXT,at INTEGER NOT NULL,PRIMARY KEY(principal_id,workspace_id))');
      // Reviews by workspace, as the lists of those asked and of its holders show them (`workspace.review.list`); the
      // workspace's own object keeps the review, from which each row can be made again.
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_reviews(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,review_json TEXT NOT NULL)');
      // Who shares which service URL (`service-shares.ts`); `ending`: they left, and their shares there are still to end.
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS service_sharers(hostname TEXT NOT NULL,workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,principal_id TEXT NOT NULL,ending INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(hostname,workspace_id,principal_id))');
      // What people who left were driving (`leaveHandles`), of the team (`scope` '') or of one project; `settled`: someone
      // drives it since, or it was left free for anyone. `left_projects`: projects whose only Lead they were.
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS left_handles(principal_id TEXT NOT NULL,scope TEXT NOT NULL,workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,left_at INTEGER NOT NULL,settled INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(principal_id,scope,workspace_id))");
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS left_projects(principal_id TEXT NOT NULL,project_id TEXT NOT NULL,left_at INTEGER NOT NULL,PRIMARY KEY(principal_id,project_id))');
      // Who left the team (`project_id` '') or a project and is not back: what an automation of theirs led an agent to ask
      // is no longer theirs to answer (`statusRows`).
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS gone_people(principal_id TEXT NOT NULL,project_id TEXT NOT NULL,PRIMARY KEY(principal_id,project_id))');
      // GitHub's number for each repository a project has, or had while something of it still names it (a share), by the
      // name the project knows it by (`owner/name`, in lowercase): which repository the project means, whatever answers
      // to that name later. Projects from before have none until GitHub is asked (`GitHubAppDO`).
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS project_repository_numbers(project_id TEXT NOT NULL,repository TEXT NOT NULL,number INTEGER NOT NULL,PRIMARY KEY(project_id,repository))');
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(project_members)').toArray().some((column) => column.name === 'follows_github')) this.ctx.storage.sql.exec('ALTER TABLE project_members ADD COLUMN follows_github INTEGER NOT NULL DEFAULT 0');
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(automation_summaries)').toArray().some((column) => column.name === 'paused_json')) this.ctx.storage.sql.exec("ALTER TABLE automation_summaries ADD COLUMN paused_json TEXT NOT NULL DEFAULT '[]'");
      // One-time: rows stored before the waiting list hold what the main conversation waited on; they become one-item lists.
      for (const row of this.ctx.storage.sql.exec<{ workspace_id: string; waiting_json: string }>("SELECT workspace_id,waiting_json FROM workspace_statuses WHERE waiting_json IS NOT NULL AND waiting_json NOT LIKE '{\"items\"%'").toArray()) {
        const legacy = LegacyWaitingOnSchema.safeParse(JSON.parse(row.waiting_json));
        this.ctx.storage.sql.exec('UPDATE workspace_statuses SET waiting_json=? WHERE workspace_id=?', JSON.stringify(legacyWaiting(legacy.success ? legacy.data : null)), row.workspace_id);
      }
      addRemoteColumns(this.ctx.storage, 'user_projects');
      this.ctx.storage.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS user_project_role ON user_projects(role) WHERE role IS NOT NULL');
      // One-time: the directory was once a stored change log replayed by cursor, redelivered by alarm.
      this.ctx.storage.sql.exec('DROP TABLE IF EXISTS app_changes; DROP TABLE IF EXISTS app_change_heads');
      if (await this.ctx.storage.getAlarm() !== null) await this.ctx.storage.deleteAlarm();
      this.watches.init();
    });
  }


  /** Every workspace the directory places, with its project (a project's base workspace has the project's id). */
  workspaceLocations(): { workspaceId: string; projectId: string }[] {
    return this.ctx.storage.sql.exec<{ workspace_id: string; project_id: string }>('SELECT workspace_id,project_id FROM workspace_projects').toArray()
      .map(row => ({ workspaceId: row.workspace_id, projectId: row.project_id }));
  }

  /** The workspaces `viewer` sees, with their projects: `workspaceLocations` narrowed as `locateWorkspace` narrows one. */
  visibleWorkspaceLocations(viewer: ProjectViewer): { workspaceId: string; projectId: string }[] {
    const locations = this.workspaceLocations();
    if (viewer.accountRole === 'owner') return locations;
    const projects = this.memberships(viewer.principalId);
    return locations.filter(location => projects.has(location.projectId));
  }

  /** The projects a principal has a row in, with their role id in each. */
  private memberships(principalId: string): Map<string, string> {
    return new Map(this.ctx.storage.sql.exec<{ project_id: string; role_id: string }>('SELECT project_id,role_id FROM project_members WHERE principal_id=?', principalId).toArray()
      .map((row) => [row.project_id, row.role_id]));
  }

  /** A project role by id: its stored edit, else its default. A membership whose custom role no longer exists reads as
   * Viewer, the least a member may do. */
  private projectRole(roleId: string): ProjectRole {
    if (roleId === DEFAULT_PROJECT_ROLES.lead.id) return DEFAULT_PROJECT_ROLES.lead;
    const row = this.ctx.storage.sql.exec<{ name: string; description: string; custom: number; allowed_json: string }>('SELECT name,description,custom,allowed_json FROM project_roles WHERE role_id=?', roleId).toArray()[0];
    if (!row) return DEFAULT_ROLES.get(roleId) ?? DEFAULT_PROJECT_ROLES.viewer;
    const allowed = z.array(z.string()).parse(JSON.parse(row.allowed_json)).filter(isProjectAction);
    return { id: roleId, name: row.name, description: row.description, fixed: false, custom: row.custom === 1, allowed: new Set(allowed) };
  }

  /** `viewer`'s role in a project, or why they have none. */
  projectAccess(viewer: ProjectViewer, projectId: string): ProjectAccess {
    const project = this.ctx.storage.sql.exec<{ name: string }>('SELECT name FROM user_projects WHERE project_id=?', projectId).toArray()[0];
    if (!project) return { status: 'refused', reason: PROJECT_NOT_IN_ACCOUNT };
    const roleId = viewer.accountRole === 'owner' ? DEFAULT_PROJECT_ROLES.lead.id : this.memberships(viewer.principalId).get(projectId);
    if (roleId === undefined) return { status: 'refused', reason: (viewer.accountRole === 'admin' ? whyMembers({ accountRole: 'admin', projectRole: null }, project.name) : null) ?? PROJECT_NOT_IN_ACCOUNT };
    const { allowed, ...role } = this.projectRole(roleId);
    return { status: 'member', project: project.name, role: { ...role, allowed: [...allowed] } };
  }

  /** The projects `viewer` is in, by name, with what their role in each allows: an Owner leads them all. It reads no
   * workspace. */
  viewerProjects(viewer: ProjectViewer): ViewerProject[] {
    const roles = viewer.accountRole === 'owner' ? null : this.memberships(viewer.principalId);
    return this.ctx.storage.sql.exec<{ project_id: string; name: string }>("SELECT project_id,name FROM user_projects WHERE lifecycle='active' AND archived_at IS NULL ORDER BY name").toArray().flatMap((row) => {
      const roleId = roles === null ? DEFAULT_PROJECT_ROLES.lead.id : roles.get(row.project_id);
      return roleId === undefined ? [] : [{ id: row.project_id, name: row.name, roleId, allowed: [...this.projectRole(roleId).allowed] }];
    });
  }

  /** Project `projectId`'s sites as it has them now (`project-sites.ts`). */
  putSiteList(projectId: string, sites: readonly StoredSite[]): void {
    this.ctx.storage.sql.exec('INSERT INTO project_site_lists(project_id,sites_json) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET sites_json=excluded.sites_json', projectId, JSON.stringify(sites));
  }
  /** Every project's sites, by project; one that hasn't taken over its Environment's yet is not there. */
  siteLists(): Partial<Record<string, StoredSite[]>> {
    return Object.fromEntries(this.ctx.storage.sql.exec<{ project_id: string; sites_json: string }>('SELECT project_id,sites_json FROM project_site_lists').toArray().map((row): [string, StoredSite[]] => [row.project_id, JSON.parse(row.sites_json)]));
  }

  /** Why `viewer` may not reach `projectId` for a call whose policy's `team` action (`ProcedurePolicy.team`) is
   * `team`, or null when they may: a role there, or an account role with `team` in a project of the account. */
  projectReach(viewer: ProjectViewer, projectId: string, team: AccountAction | undefined): string | null {
    const access = this.projectAccess(viewer, projectId);
    if (access.status === 'member') return null;
    const inAccount = this.ctx.storage.sql.exec('SELECT 1 FROM user_projects WHERE project_id=?', projectId).toArray().length > 0;
    return inAccount && team !== undefined && whyAccount(viewer.accountRole, team) === null ? null : access.reason;
  }

  /** `viewer`'s role ids across the account's projects: Lead for an Owner, who leads every project. */
  projectRoleIds(viewer: ProjectViewer): string[] {
    return viewer.accountRole === 'owner' ? [DEFAULT_PROJECT_ROLES.lead.id] : [...new Set(this.memberships(viewer.principalId).values())];
  }

  /** The projects `viewer` sees, as `list` reads them. */
  visibleProjects(viewer: ProjectViewer, lifecycle?: 'active' | 'archived'): CloudProjectSummary[] {
    const listed = this.list(lifecycle);
    if (viewer.accountRole === 'owner') return listed;
    const projects = this.memberships(viewer.principalId);
    return listed.filter((project) => projects.has(project.id));
  }

  /** What a secret's rule reads of `principalId` (account role `accountRole`, null when not an active person) in
   * `projectId`'s `workspaceId` (null: its project space, the workspace with the project's id): their project role
   * there (Lead for an Owner), whether they hold it, and every project role with its name. */
  secretReach(input: { principalId: string; accountRole: AccountRole | null; projectId: string; workspaceId: string | null }): { projectRole: string | null; holding: boolean; projectName: string; roleIds: string[]; roleNames: Record<string, string> } {
    const project = this.ctx.storage.sql.exec<{ name: string }>('SELECT name FROM user_projects WHERE project_id=?', input.projectId).toArray()[0];
    const roles = this.projectRoles();
    return {
      projectRole: input.accountRole === null ? null : input.accountRole === 'owner' ? DEFAULT_PROJECT_ROLES.lead.id : this.memberships(input.principalId).get(input.projectId) ?? null,
      holding: this.handleHolders(input.workspaceId ?? input.projectId).some((holder) => holder.principalId === input.principalId),
      projectName: project?.name ?? input.projectId,
      roleIds: roles.map((role) => role.roleId),
      roleNames: Object.fromEntries(roles.map((role) => [role.roleId, role.name])),
    };
  }

  /** The most `viewer` may grant an MCP client (`sliceCeiling`): their active projects, each with their role there.
   * `holder`: the bot's name when `viewer` is a bot, for the refusals. */
  sliceCeiling(viewer: ProjectViewer, holder?: string): SliceCeiling {
    const memberOf = this.memberships(viewer.principalId);
    return sliceCeiling({ accountRole: viewer.accountRole, ...(holder === undefined ? {} : { holder }), memberships: this.visibleProjects(viewer, 'active').map((project) => ({
      projectId: project.id, projectName: project.name, role: this.projectRole(viewer.accountRole === 'owner' ? DEFAULT_PROJECT_ROLES.lead.id : memberOf.get(project.id) ?? DEFAULT_PROJECT_ROLES.viewer.id),
    })) });
  }

  /** The projects an Admin is not in, by name, with how many people have a row in each; Owners, who are in every
   * project, are not counted. */
  private joinable(memberOf: ReadonlyMap<string, string>): JoinableProject[] {
    return this.ctx.storage.sql.exec<{ project_id: string; name: string; members: number }>(
      "SELECT p.project_id,p.name,(SELECT COUNT(*) FROM project_members m WHERE m.project_id=p.project_id) AS members FROM user_projects p WHERE p.lifecycle!='deleting' ORDER BY p.name",
    ).toArray().filter((row) => !memberOf.has(row.project_id)).map((row) => ({ projectId: row.project_id, name: row.name, memberCount: row.members }));
  }

  /** What `viewer`'s directory sockets see. */
  private directoryView(viewer: ProjectViewer): DirectoryView {
    if (viewer.accountRole === 'owner') return OWNER_VIEW;
    const memberOf = this.memberships(viewer.principalId);
    const admin = viewer.accountRole === 'admin';
    const projects = new Map([...memberOf].map(([projectId, roleId]): [string, DirectoryRole] => {
      const { id, name, allowed } = this.projectRole(roleId);
      return [projectId, { id, name, allowed: [...allowed] }];
    }));
    // Someone who sees only the team's machines and their own has a group of their own.
    const machines = whyAccount(viewer.accountRole, 'account.resources') === null ? null : viewer;
    const memberships = [...memberOf].sort(([a], [b]) => a.localeCompare(b));
    return { key: JSON.stringify(machines === null ? [viewer.accountRole, memberships] : [viewer.accountRole, memberships, viewer.principalId]), projects, machines, joinable: admin ? this.joinable(memberOf) : null };
  }

  /** Puts a principal in a project as `roleId`, or changes their role there, by hand: `by` (else `addedBy`) decided it, and
   * GitHub leaves it alone from then on (`followGitHub`). The caller has decided who may (`whyMembers`,
   * `whyChangeMemberRole`). Their open tabs read their directory again. */
  putProjectMember(input: { projectId: string; principalId: string; roleId: string; joinedVia: 'direct' | 'join'; addedBy: string; by?: string }): void {
    if (!this.ctx.storage.sql.exec('SELECT 1 FROM user_projects WHERE project_id=?', input.projectId).toArray().length) throw new Error(PROJECT_NOT_IN_ACCOUNT);
    if (!DEFAULT_ROLES.has(input.roleId) && !this.ctx.storage.sql.exec('SELECT 1 FROM project_roles WHERE role_id=?', input.roleId).toArray().length) throw new Error(`Project role ${input.roleId} does not exist`);
    const before = new Set(this.memberships(input.principalId).keys());
    this.ctx.storage.transactionSync(() => {
      this.writeMember(input, false);
      this.markByHand(input.projectId, input.principalId, input.by ?? input.addedBy);
    });
    this.resendMemberships(input.principalId, before);
    // Admins' member counts changed.
    this.broadcastDirectory();
  }

  /** In the caller's transaction: a membership row, or its new role; `follows`, GitHub gives it. */
  private writeMember(input: { projectId: string; principalId: string; roleId: string; joinedVia: 'direct' | 'join'; addedBy: string }, follows: boolean): void {
    this.ctx.storage.sql.exec(`INSERT INTO project_members(project_id,principal_id,role_id,joined_via,added_by,added_at,follows_github) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(project_id,principal_id) DO UPDATE SET role_id=excluded.role_id,follows_github=excluded.follows_github`, input.projectId, input.principalId, input.roleId, input.joinedVia, input.addedBy, new Date().toISOString(), follows ? 1 : 0);
    this.ctx.storage.sql.exec("DELETE FROM gone_people WHERE principal_id=? AND project_id IN ('',?)", input.principalId, input.projectId);
    this.doubtShares(input.principalId);
  }
  private markByHand(projectId: string, principalId: string, by: string): void {
    this.ctx.storage.sql.exec('INSERT INTO hand_set_roles(project_id,principal_id,set_by,set_at) VALUES(?,?,?,?) ON CONFLICT(project_id,principal_id) DO UPDATE SET set_by=excluded.set_by,set_at=excluded.set_at', projectId, principalId, by, Date.now());
  }

  /** Gives somebody who joined with GitHub the project roles GitHub gives them now: `roles` has every project GitSpace
   * could read their access to, null where they have none. A place somebody set by hand stays (`hand_set_roles`), and so
   * does a row GitHub did not give. Answers what changed; `to` null where they have to leave a project they are still in,
   * which the caller ends as any leaving of a project ends (`leaveProject`). */
  followGitHub(input: { principalId: string; roles: readonly { projectId: string; roleId: 'contributor' | 'viewer' | null }[] }): { projectId: string; project: string; from: string | null; to: string | null }[] {
    const { sql } = this.ctx.storage;
    const before = new Set(this.memberships(input.principalId).keys());
    const changes = this.ctx.storage.transactionSync(() => input.roles.flatMap(({ projectId, roleId }) => {
      const project = sql.exec<{ name: string }>('SELECT name FROM user_projects WHERE project_id=?', projectId).toArray()[0];
      if (!project || sql.exec('SELECT 1 FROM hand_set_roles WHERE project_id=? AND principal_id=?', projectId, input.principalId).toArray().length) return [];
      const held = sql.exec<{ role_id: string; follows_github: number }>('SELECT role_id,follows_github FROM project_members WHERE project_id=? AND principal_id=?', projectId, input.principalId).toArray()[0];
      if (held?.follows_github === 0 || (held?.role_id ?? null) === roleId) return [];
      if (roleId !== null) this.writeMember({ projectId, principalId: input.principalId, roleId, joinedVia: 'direct', addedBy: SYSTEM_ACTOR }, true);
      return [{ projectId, project: project.name, from: held?.role_id ?? null, to: roleId }];
    }));
    if (changes.some((change) => change.to !== null)) {
      this.resendMemberships(input.principalId, before);
      this.broadcastDirectory();
    }
    return changes;
  }

  /** GitHub decides `principalId`'s role in a project again. The caller has read what GitHub gives them there, and applies
   * it next (`followGitHub`). */
  forgetHandSetRole(projectId: string, principalId: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM hand_set_roles WHERE project_id=? AND principal_id=?', projectId, principalId);
      this.ctx.storage.sql.exec('UPDATE project_members SET follows_github=1 WHERE project_id=? AND principal_id=?', projectId, principalId);
    });
  }

  /** The projects somebody took `principalId` out of by hand, so GitHub doesn't put them back, with who did. */
  keptOut(principalId: string): { projectId: string; project: string; by: string }[] {
    return this.ctx.storage.sql.exec<{ project_id: string; name: string; set_by: string }>(
      'SELECT h.project_id,p.name,h.set_by FROM hand_set_roles h JOIN user_projects p ON p.project_id=h.project_id LEFT JOIN project_members m ON m.project_id=h.project_id AND m.principal_id=h.principal_id WHERE h.principal_id=? AND m.project_id IS NULL ORDER BY p.name', principalId,
    ).toArray().map((row) => ({ projectId: row.project_id, project: row.name, by: row.set_by }));
  }

  /** Puts a person who joined through an invitation in its projects, `addedBy` its sender. A project deleted since, or
   * whose role no longer exists, is skipped, and a project they are already in keeps their role there, so applying the
   * same invitation again changes nothing. Answers the memberships it added. */
  joinInvitedProjects(input: { principalId: string; addedBy: string; projects: readonly { projectId: string; roleId: string }[] }): { projectId: string; roleId: string }[] {
    const { sql } = this.ctx.storage;
    const before = new Set(this.memberships(input.principalId).keys());
    const added = this.ctx.storage.transactionSync(() => input.projects.filter((project) => sql.exec('SELECT 1 FROM user_projects WHERE project_id=?', project.projectId).toArray().length
      && (DEFAULT_ROLES.has(project.roleId) || sql.exec('SELECT 1 FROM project_roles WHERE role_id=?', project.roleId).toArray().length)
      && sql.exec(`INSERT INTO project_members(project_id,principal_id,role_id,joined_via,added_by,added_at) VALUES(?,?,?,'direct',?,?)
        ON CONFLICT(project_id,principal_id) DO NOTHING`, project.projectId, input.principalId, project.roleId, input.addedBy, new Date().toISOString()).rowsWritten > 0));
    for (const { projectId } of added) sql.exec("DELETE FROM gone_people WHERE principal_id=? AND project_id IN ('',?)", input.principalId, projectId);
    if (added.length > 0) {
      this.resendMemberships(input.principalId, before);
      this.broadcastDirectory();
    }
    return added;
  }

  /** Takes a principal out of a project; their open tabs drop it, they let go of every handle there (a workspace no one
   * else holds is free, its requests cancelled) and their open requests there are cancelled (Q-H8), in one step; then
   * their cleared shells there close. `by`: who took them out by hand, so GitHub doesn't put them back; null when GitHub
   * did. Answers the workspaces they let go of; null when they were not in it. For a worker on the release before
   * `leaveHandles`, which also records what is left to end. */
  async removeProjectMember(projectId: string, principalId: string, by: string | null = null): Promise<{ workspaceId: string; projectId: string }[] | null> {
    const before = new Set(this.memberships(principalId).keys());
    const released = this.ctx.storage.transactionSync(() => this.takeOut(projectId, principalId, by) ? this.dropHandles(principalId, projectId) : null);
    if (released === null) return null;
    for (const handle of released) void this.sendHolders(handle.workspaceId, { left: [principalId] });
    this.sendLeft(principalId, projectId);
    this.resendMemberships(principalId, before);
    this.broadcastDirectory();
    await closeShellsOnLeave(this.env, [principalId], projectId);
    await this.endLeftShares();
    return released;
  }

  /** In the caller's transaction: a principal's membership row goes; false when they were not in the project. */
  private takeOut(projectId: string, principalId: string, by: string | null): boolean {
    const gone = this.ctx.storage.sql.exec('DELETE FROM project_members WHERE project_id=? AND principal_id=? RETURNING project_id', projectId, principalId).toArray().length > 0;
    if (gone && by !== null) this.markByHand(projectId, principalId, by);
    return gone;
  }

  /** Somebody leaves the team (`projectId` null), or one project, which takes them out of it (`by`: `removeProjectMember`):
   * they let go of every handle there and their open requests are cancelled, in one step with a record of what they were
   * driving and, leaving the team, of the projects whose only Lead they were among `people`, the active people and bots
   * left. Answers the workspaces they were driving. `leftAt` names this leaving: calling it again for the same one
   * answers the same. */
  async leaveHandles(input: { principalId: string; projectId: string | null; leftAt: number; people: readonly string[]; by: string | null }): Promise<{ workspaceId: string; projectId: string }[]> {
    const { sql } = this.ctx.storage;
    const { principalId, projectId, leftAt } = input, scope = projectId ?? '';
    const before = new Set(this.memberships(principalId).keys());
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM left_handles WHERE principal_id=? AND scope=? AND left_at<>?', principalId, scope, leftAt);
      if (projectId === null) {
        sql.exec('DELETE FROM left_projects WHERE principal_id=? AND left_at<>?', principalId, leftAt);
        for (const led of this.withoutLead(sql.exec<{ project_id: string }>('SELECT project_id FROM project_members WHERE principal_id=? AND role_id=?', principalId, DEFAULT_PROJECT_ROLES.lead.id).toArray().map((row) => row.project_id), input.people)) {
          sql.exec('INSERT OR IGNORE INTO left_projects(principal_id,project_id,left_at) VALUES(?,?,?)', principalId, led, leftAt);
        }
      }
      if (projectId !== null) this.takeOut(projectId, principalId, input.by);
      for (const handle of this.dropHandles(principalId, projectId)) {
        sql.exec('INSERT INTO left_handles(principal_id,scope,workspace_id,project_id,left_at,settled) VALUES(?,?,?,?,?,0) ON CONFLICT(principal_id,scope,workspace_id) DO UPDATE SET project_id=excluded.project_id,left_at=excluded.left_at,settled=0',
          principalId, scope, handle.workspaceId, handle.projectId, leftAt);
      }
    });
    const workspaces = this.leftHandles(principalId, projectId);
    for (const handle of workspaces) void this.sendHolders(handle.workspaceId, { left: [principalId] });
    this.sendLeft(principalId, projectId);
    if (projectId !== null) {
      this.resendMemberships(principalId, before);
      this.broadcastDirectory();
      // A service they have open there ends; should this fail, its next request or message is checked again.
      await acrossRelease(() => this.env.RELAY.getByName(this.env.RELAY_NAME).serviceAccessChanged())
        .catch((error: unknown) => console.error(JSON.stringify({ event: 'service_sessions_end_failed', projectId, message: error instanceof Error ? error.message : String(error) })));
    }
    await closeShellsOnLeave(this.env, [principalId], projectId);
    return workspaces;
  }

  /** What somebody was driving when they left the team (`projectId` null) or a project. */
  private leftHandles(principalId: string, projectId: string | null): { workspaceId: string; projectId: string }[] {
    return this.ctx.storage.sql.exec<{ workspace_id: string; project_id: string }>('SELECT workspace_id,project_id FROM left_handles WHERE principal_id=? AND scope=? ORDER BY workspace_id', principalId, projectId ?? '').toArray()
      .map((row) => ({ workspaceId: row.workspace_id, projectId: row.project_id }));
  }

  /** Those of `leftHandles` nobody drives now: their agents stop. */
  leftUndriven(principalId: string, projectId: string | null): { workspaceId: string; projectId: string }[] {
    return this.leftHandles(principalId, projectId).filter((handle) => this.handleHolders(handle.workspaceId).length === 0);
  }

  /** Somebody's leaving a project is done with: nothing lists what they were driving there. */
  forgetLeftProjectHandles(principalId: string, projectId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM left_handles WHERE principal_id=? AND scope=?', principalId, projectId);
  }

  /** Of `projectIds`, those where none of `people` is a Lead. */
  private withoutLead(projectIds: readonly string[], people: readonly string[]): string[] {
    const active = new Set(people);
    return projectIds.filter((projectId) => !this.ctx.storage.sql.exec<{ principal_id: string }>('SELECT principal_id FROM project_members WHERE project_id=? AND role_id=?', projectId, DEFAULT_PROJECT_ROLES.lead.id).toArray()
      .some((row) => active.has(row.principal_id)));
  }

  /** What somebody who left the team left here: the open workspaces they were driving that nobody drove since, and the
   * projects whose only Lead they were that have none among `people` still. A project's base workspace has its name. */
  async leftBehind(principalId: string, people: readonly string[]): Promise<{ workspaces: { projectId: string; project: string; workspaceId: string; name: string }[]; withoutLead: { projectId: string; project: string }[] }> {
    const { sql } = this.ctx.storage;
    const held = sql.exec<{ workspace_id: string; project_id: string; name: string }>(`SELECT l.workspace_id,l.project_id,p.name FROM left_handles l JOIN workspace_projects w ON w.workspace_id=l.workspace_id JOIN user_projects p ON p.project_id=l.project_id
      WHERE l.principal_id=? AND l.scope='' AND l.settled=0 ORDER BY p.name,l.workspace_id`, principalId).toArray();
    const open = new Map(held.length === 0 ? [] : (await this.directorySnapshot()).workspaces.map((workspace) => [workspace.id, workspace]));
    const led = sql.exec<{ project_id: string; name: string }>('SELECT l.project_id,p.name FROM left_projects l JOIN user_projects p ON p.project_id=l.project_id WHERE l.principal_id=? ORDER BY p.name', principalId).toArray();
    const leaderless = new Set(this.withoutLead(led.map((row) => row.project_id), people));
    return {
      workspaces: held.flatMap((row) => {
        const workspace = open.get(row.workspace_id);
        if (workspace !== undefined && workspace.lifecycle !== 'active') return [];
        return [{ projectId: row.project_id, project: row.name, workspaceId: row.workspace_id, name: workspace?.name ?? (row.workspace_id === row.project_id ? row.name : row.workspace_id) }];
      }),
      withoutLead: led.filter((row) => leaderless.has(row.project_id)).map((row) => ({ projectId: row.project_id, project: row.name })),
    };
  }

  /** The workspaces somebody who left was driving in `projectIds` (null: everywhere) stay free for anyone to take: they
   * are off the list of what the person left. */
  leaveLeftWorkspaces(principalId: string, projectIds: readonly string[] | null): void {
    this.ctx.storage.sql.exec("UPDATE left_handles SET settled=1 WHERE principal_id=? AND scope='' AND (? IS NULL OR project_id IN (SELECT value FROM json_each(?)))", principalId, projectIds === null ? null : 1, JSON.stringify(projectIds ?? []));
  }

  /** A project whose only Lead left is the Owners' to run: it is off the list of what the person left. */
  leaveLeftProject(principalId: string, projectId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM left_projects WHERE principal_id=? AND project_id=?', principalId, projectId);
  }

  /** Ends every service link somebody who left the team (`projectId` null) or a project made there. Answers the service
   * URLs whose links ended, and how many could not be reached; calling it again tries those. */
  async endLeaverShares(principalId: string, projectId: string | null): Promise<{ ended: { hostname: string; projectId: string }[]; failed: number }> {
    const { sql } = this.ctx.storage;
    const rows = sql.exec<{ hostname: string; workspace_id: string; project_id: string }>('UPDATE service_sharers SET ending=1 WHERE principal_id=? AND (? IS NULL OR project_id=?) RETURNING hostname,workspace_id,project_id', principalId, projectId, projectId).toArray();
    const ended = await Promise.all(rows.map(async (row) => await this.endShare(row.hostname, row.workspace_id, principalId) ? { hostname: row.hostname, projectId: row.project_id } : null));
    return { ended: ended.filter((share) => share !== null), failed: ended.filter((share) => share === null).length };
  }

  /** People removed from the account let go of every handle they hold, their open requests are cancelled, and their
   * cleared shells close. Answers the workspaces each let go of; none when they held nothing, so calling it again
   * changes nothing. */
  async releaseHandles(principalIds: readonly string[]): Promise<{ principalId: string; workspaceId: string; projectId: string }[]> {
    const released = this.ctx.storage.transactionSync(() => principalIds.flatMap((principalId) => this.dropHandles(principalId, null).map((handle) => ({ principalId, ...handle }))));
    for (const [workspaceId, handles] of Map.groupBy(released, (handle) => handle.workspaceId)) void this.sendHolders(workspaceId, { left: handles.map((handle) => handle.principalId) });
    for (const principalId of principalIds) this.sendLeft(principalId, null);
    await closeShellsOnLeave(this.env, principalIds, null);
    await this.endLeftShares();
    return released;
  }

  /** Records that a person shares a workspace's service URL, so their shares end when they leave (`dropHandles`) or may no
   * longer make them (`endLostShares`). */
  recordSharer(sharer: { hostname: string; workspaceId: string; projectId: string; principalId: string }): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO service_sharers(hostname,workspace_id,project_id,principal_id,ending) VALUES(?,?,?,?,0) ON CONFLICT(hostname,workspace_id,principal_id) DO UPDATE SET project_id=excluded.project_id,ending=0',
      sharer.hostname, sharer.workspaceId, sharer.projectId, sharer.principalId,
    );
  }

  /** Marks what a person shares, or everyone does, to be checked against their permission (`endLostShares`): their role
   * changes. */
  doubtShares(principalId: string | null): void {
    this.ctx.storage.sql.exec('UPDATE service_sharers SET ending=2 WHERE ending=0 AND (? IS NULL OR principal_id=?)', principalId, principalId);
  }

  /** Ends the shares of people who left, and of those whose role changed (`doubtShares`) what they may no longer share:
   * `people` is the team's active people with their team roles. One that fails is tried again by the next removal, role
   * change or read of the team's people. */
  async endLostShares(people: readonly ProjectViewer[]): Promise<void> {
    const { sql } = this.ctx.storage;
    const doubted = sql.exec<{ hostname: string; workspace_id: string; project_id: string; principal_id: string }>('SELECT hostname,workspace_id,project_id,principal_id FROM service_sharers WHERE ending=2').toArray();
    await Promise.all(doubted.map(async ({ hostname, workspace_id: workspaceId, project_id: projectId, principal_id: principalId }) => {
      const settle = (ending: 0 | 1) => sql.exec('UPDATE service_sharers SET ending=? WHERE hostname=? AND workspace_id=? AND principal_id=? AND ending=2', ending, hostname, workspaceId, principalId);
      const person = people.find((candidate) => candidate.principalId === principalId);
      const access = person === undefined ? null : this.projectAccess(person, projectId);
      // No longer in the project: every share of theirs there ends below, as if they had been removed from it.
      if (access?.status !== 'member') { settle(1); return; }
      if (access.role.allowed.includes('services.share')) { settle(0); return; }
      try {
        const registry = () => this.env.HOSTED_ROUTES.getByName(hostname);
        const kept = await acrossRelease(() => registry().endOutsideSharesOf(this.env.ACCOUNT_ID, workspaceId, principalId));
        // Open to anyone with a GitHub account, it takes the permission as well.
        if (kept && await repositoriesVisibility(this.env, kept.repositories) === 'public') await acrossRelease(() => registry().revokeShare(this.env.ACCOUNT_ID, workspaceId, kept.id));
        settle(0);
      } catch (error) { console.error(JSON.stringify({ event: 'share_end_failed', hostname, workspaceId, message: error instanceof Error ? error.message : String(error) })); }
    }));
    await this.endLeftShares();
  }

  /** Ends the shares of people who left their project or the team. One that fails is tried again as `endLostShares` says. */
  private async endLeftShares(): Promise<void> {
    const rows = this.ctx.storage.sql.exec<{ hostname: string; workspace_id: string; principal_id: string }>('SELECT hostname,workspace_id,principal_id FROM service_sharers WHERE ending=1').toArray();
    await Promise.all(rows.map((row) => this.endShare(row.hostname, row.workspace_id, row.principal_id)));
  }

  /** Ends what a person who left shares of one service URL; false, logged, when it could not be reached. */
  private async endShare(hostname: string, workspaceId: string, principalId: string): Promise<boolean> {
    try {
      await acrossRelease(() => this.env.HOSTED_ROUTES.getByName(hostname).endSharesOf(this.env.ACCOUNT_ID, workspaceId, principalId));
      this.ctx.storage.sql.exec('DELETE FROM service_sharers WHERE hostname=? AND workspace_id=? AND principal_id=? AND ending=1', hostname, workspaceId, principalId);
      return true;
    } catch (error) {
      console.error(JSON.stringify({ event: 'share_end_failed', hostname, workspaceId, message: error instanceof Error ? error.message : String(error) }));
      return false;
    }
  }

  /** In the caller's transaction: `principalId` lets go of their handles (in `projectId`, else everywhere), and the
   * services they share there are marked to end (`endLeftShares`); a workspace left with no holders has its open requests
   * cancelled, and so are their own open requests. Answers the workspaces they let go of; `sendLeft` tells the rest. */
  private dropHandles(principalId: string, projectId: string | null): { workspaceId: string; projectId: string }[] {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    const released = sql.exec<{ workspace_id: string; project_id: string }>('DELETE FROM workspace_handles WHERE principal_id=? AND (? IS NULL OR project_id=?) RETURNING workspace_id,project_id', principalId, projectId, projectId)
      .toArray().map((row) => ({ workspaceId: row.workspace_id, projectId: row.project_id }));
    for (const handle of released) {
      if (this.handleHolders(handle.workspaceId).length === 0) sql.exec("UPDATE handle_requests SET state='cancelled',decided_at=? WHERE workspace_id=? AND state='open'", now, handle.workspaceId);
    }
    sql.exec("UPDATE handle_requests SET state='cancelled',decided_at=? WHERE requester=? AND (? IS NULL OR project_id=?) AND state='open'", now, principalId, projectId, projectId);
    sql.exec('UPDATE service_sharers SET ending=1 WHERE principal_id=? AND (? IS NULL OR project_id=?)', principalId, projectId, projectId);
    sql.exec('INSERT OR IGNORE INTO gone_people(principal_id,project_id) VALUES(?,?)', principalId, projectId ?? '');
    return released;
  }

  /** What else changes for others when somebody leaves the team (`projectId` null) or a project: their requests for a
   * handle are gone, and the questions their automations led to wait for somebody else. */
  private sendLeft(principalId: string, projectId: string | null): void {
    this.sendWaits();
    for (const row of this.ctx.storage.sql.exec<{ workspace_id: string }>('SELECT workspace_id FROM workspace_statuses WHERE (? IS NULL OR project_id=?) AND instr(waiting_json,?)>0', projectId, projectId, principalId).toArray()) this.sendStatus(row.workspace_id);
  }

  /** A project's membership rows, oldest first, with each role's name. Owners have none. */
  projectMembers(projectId: string): ProjectMembership[] {
    return this.ctx.storage.sql.exec<{ principal_id: string; role_id: string; joined_via: string; added_by: string; added_at: string; follows_github: number; set_by: string | null }>(
      `SELECT m.principal_id,m.role_id,m.joined_via,m.added_by,m.added_at,m.follows_github,h.set_by FROM project_members m
       LEFT JOIN hand_set_roles h ON h.project_id=m.project_id AND h.principal_id=m.principal_id WHERE m.project_id=? ORDER BY m.added_at,m.principal_id`, projectId,
    ).toArray().map((row) => ({
      principalId: row.principal_id, roleId: row.role_id, role: this.projectRole(row.role_id).name,
      joinedVia: row.joined_via === 'join' ? 'join' : 'direct', addedBy: row.added_by, addedAt: row.added_at, source: { follows: row.follows_github === 1, by: row.set_by },
    }));
  }

  /** Who has a role in each of `projectIds`, in one read. */
  rolesInProjects(projectIds: readonly string[]): { projectId: string; principalId: string; roleId: string }[] {
    return this.ctx.storage.sql.exec<{ project_id: string; principal_id: string; role_id: string }>('SELECT project_id,principal_id,role_id FROM project_members WHERE project_id IN (SELECT value FROM json_each(?))', JSON.stringify(projectIds)).toArray()
      .map((row) => ({ projectId: row.project_id, principalId: row.principal_id, roleId: row.role_id }));
  }

  /** The projects a principal has a row in, by name, with their role in each. */
  principalProjects(principalId: string): { projectId: string; project: string; roleId: string; role: string; joinedVia: 'direct' | 'join'; source: { follows: boolean; by: string | null } }[] {
    return this.ctx.storage.sql.exec<{ project_id: string; name: string; role_id: string; joined_via: string; follows_github: number; set_by: string | null }>(
      `SELECT m.project_id,p.name,m.role_id,m.joined_via,m.follows_github,h.set_by FROM project_members m JOIN user_projects p ON p.project_id=m.project_id
       LEFT JOIN hand_set_roles h ON h.project_id=m.project_id AND h.principal_id=m.principal_id WHERE m.principal_id=? ORDER BY p.name`, principalId,
    ).toArray().map((row) => ({ projectId: row.project_id, project: row.name, roleId: row.role_id, role: this.projectRole(row.role_id).name, joinedVia: row.joined_via === 'join' ? 'join' : 'direct', source: { follows: row.follows_github === 1, by: row.set_by } }));
  }

  /** Every project role: Lead, the defaults with their edits, then custom roles by name, each with how many
   * memberships hold it. */
  projectRoles(): ProjectRoleView[] {
    const held = new Map(this.ctx.storage.sql.exec<{ role_id: string; holders: number }>('SELECT role_id,COUNT(*) AS holders FROM project_members GROUP BY role_id').toArray()
      .map((row) => [row.role_id, row.holders]));
    const custom = this.ctx.storage.sql.exec<{ role_id: string }>('SELECT role_id FROM project_roles WHERE custom=1 ORDER BY name').toArray().map((row) => row.role_id);
    return [...DEFAULT_ROLES.keys(), ...custom].map((roleId) => {
      const { id, allowed, ...role } = this.projectRole(roleId);
      return { roleId: id, ...role, allowed: [...allowed], holders: held.get(id) ?? 0 };
    });
  }

  /** A custom role, `custom-<uuid>`. */
  createProjectRole(input: { name: string; description: string; allowed: readonly string[] }): ProjectRoleView {
    const roleId = `custom-${crypto.randomUUID()}`;
    const role = this.projectRoleFields(roleId, input);
    this.ctx.storage.sql.exec('INSERT INTO project_roles(role_id,name,description,custom,allowed_json) VALUES(?,?,?,1,?)', roleId, role.name, role.description, JSON.stringify(role.allowed));
    return this.roleView(roleId);
  }

  /** Edits a default role (stored as its edit) or a custom one; every holder's actions change with it. Lead is fixed. */
  updateProjectRole(input: { roleId: string; name: string; description: string; allowed: readonly string[] }): ProjectRoleView {
    if (input.roleId === DEFAULT_PROJECT_ROLES.lead.id) throw new Error('Lead is fixed: it has every permission');
    const custom = !DEFAULT_ROLES.has(input.roleId);
    if (custom && !this.ctx.storage.sql.exec('SELECT 1 FROM project_roles WHERE role_id=?', input.roleId).toArray().length) throw new Error(`Project role ${input.roleId} does not exist`);
    const role = this.projectRoleFields(input.roleId, input);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`INSERT INTO project_roles(role_id,name,description,custom,allowed_json) VALUES(?,?,?,?,?)
        ON CONFLICT(role_id) DO UPDATE SET name=excluded.name,description=excluded.description,allowed_json=excluded.allowed_json`, input.roleId, role.name, role.description, custom ? 1 : 0, JSON.stringify(role.allowed));
      this.doubtShares(null);
    });
    // Its members' directory projects carry it as their `viewerRole`.
    this.broadcastDirectory();
    return this.roleView(input.roleId);
  }

  /** Deletes a custom role no membership holds; the defaults stay. */
  deleteProjectRole(roleId: string): void {
    if (DEFAULT_ROLES.has(roleId)) throw new Error('The default project roles can’t be deleted');
    if (!this.ctx.storage.sql.exec('SELECT 1 FROM project_roles WHERE role_id=?', roleId).toArray().length) throw new Error(`Project role ${roleId} does not exist`);
    const role = this.roleView(roleId);
    if (role.holders > 0) throw new Error(`${role.name} is held by ${role.holders} ${role.holders === 1 ? 'member' : 'members'}: give them another project role first`);
    this.ctx.storage.sql.exec('DELETE FROM project_roles WHERE role_id=?', roleId);
  }

  private roleView(roleId: string): ProjectRoleView {
    const { id, allowed, ...role } = this.projectRole(roleId);
    const holders = this.ctx.storage.sql.exec<{ holders: number }>('SELECT COUNT(*) AS holders FROM project_members WHERE role_id=?', roleId).one().holders;
    return { roleId: id, ...role, allowed: [...allowed], holders };
  }

  /** A role's edited fields, checked: a name no other role has, and known project actions. */
  private projectRoleFields(roleId: string, input: { name: string; description: string; allowed: readonly string[] }): { name: string; description: string; allowed: ProjectAction[] } {
    const name = input.name.trim();
    if (!name) throw new Error('A project role needs a name');
    if (this.projectRoles().some((role) => role.roleId !== roleId && role.name.toLowerCase() === name.toLowerCase())) throw new Error(`A project role named ${name} already exists`);
    const unknown = input.allowed.filter((action) => !isProjectAction(action));
    if (unknown.length) throw new Error(`Unknown project actions: ${unknown.join(', ')}`);
    return { name, description: input.description.trim(), allowed: [...new Set(input.allowed.filter(isProjectAction))] };
  }

  /** After a principal's projects change, each of their open tabs is told of every project it no longer sees (the
   * `revision: null` slice a deleted project sends), then reads its whole directory and status rows again: with its
   * projects, its group of sockets changed. Runs before the change's broadcast, so a group this makes is sent only what
   * changes after. An Owner's tabs see every project still. */
  private resendMemberships(principalId: string, before: ReadonlySet<string>): void {
    let directory: AccountDirectorySnapshot | null = null;
    for (const socket of this.ctx.getWebSockets()) {
      const viewer = socketViewer(socket);
      if (!viewer || viewer.principalId !== principalId || viewer.accountRole === 'owner') continue;
      const view = this.directoryView(viewer);
      directory ??= this.directory.snapshot(this.list());
      const shown = visibleDirectory(directory, view);
      this.seedSlices(view, shown);
      const left = [...before].filter((projectId) => !view.projects?.has(projectId));
      this.ctx.waitUntil(this.sendDirectory(socket, [
        ...left.map((projectId) => JSON.stringify({ type: 'directory.project', projectId, revision: null, workspaces: [], placements: [], operations: [] } satisfies AccountDirectoryMessage)),
        JSON.stringify({ type: 'directory', snapshot: shown } satisfies AccountDirectoryMessage),
        JSON.stringify({ type: 'statuses', rows: this.visibleStatusRows(view) }),
      ]));
    }
    // What needs somebody follows their roles, for them and for whoever stands in for them.
    this.liveNotices([{ ...accountLiveKey('needs-you'), version: Date.now() }]);
  }

  /** A socket given its whole directory starts its group's record of slices sent, when the group has none: the next
   * change then sends only what differs. An Owner's group keeps the record it had before people saw different projects. */
  private seedSlices(view: DirectoryView, shown: AccountDirectorySnapshot): void {
    if (view.projects === null || this.sentSlices.has(view.key)) return;
    this.sentSlices.set(view.key, new Map([...accountDirectorySlices(shown)].map(([key, slice]) => [key, JSON.stringify(slice)])));
  }

  /** A workspace's status, its open items, its plan step or its main agent's latest message changed: keep its one row,
   * and send a changed row to every open tab. `since` moves only when its activity (the status color) or what it waits
   * on changes, not its machine or sync counts or its latest message. A workspace's sends can arrive out of order; one
   * older than the row (by its snapshot `cursor`, which only grows) is dropped. */
  setWorkspaceStatus(row: WorkspaceStatusSend): void {
    const parsed = workspaceStatusRowSchema.parse(row);
    const { projectId, workspaceId, status, preview } = parsed;
    const cursor = z.number().int().nonnegative().parse(row.cursor);
    const summary = JSON.stringify(status);
    const waiting = JSON.stringify(parsed.waiting ?? legacyWaiting(LegacyWaitingOnSchema.parse(row.waitingOn ?? null)));
    const planStep = JSON.stringify(WorkspacePlanStepSchema.nullable().parse(row.planStep ?? null)), asked = JSON.stringify(parsed.asked), work = JSON.stringify(parsed.work);
    const lastReply = WorkspaceReportSchema.shape.lastReply.parse(row.lastReply);
    const source = JSON.stringify(WorkspaceReportSchema.shape.lastReplySource.parse(row.lastReplySource ?? null));
    const stored = this.ctx.storage.sql.exec<{ summary: string; waiting_json: string | null; plan_step_json: string | null; since: string | null; last_reply: string | null; last_reply_source: string | null; status_cursor: number | null; preview: string | null; asked_json: string | null; work_json: string | null }>('SELECT summary,waiting_json,plan_step_json,since,last_reply,last_reply_source,status_cursor,preview,asked_json,work_json FROM workspace_statuses WHERE workspace_id=?', workspaceId).toArray()[0];
    if (stored?.status_cursor != null && cursor < stored.status_cursor) return;
    this.words.worked(projectId, workspaceId);
    const shown = stored?.summary === summary && stored.preview === preview && stored.waiting_json === waiting && (stored.plan_step_json ?? 'null') === planStep && (stored.asked_json ?? 'null') === asked && (stored.work_json ?? 'null') === work;
    if (shown && stored?.last_reply === lastReply && (stored.last_reply_source ?? 'null') === source) {
      this.ctx.storage.sql.exec('UPDATE workspace_statuses SET status_cursor=? WHERE workspace_id=?', cursor, workspaceId);
      return;
    }
    const activityChanged = !stored || stored.waiting_json !== waiting || workspaceStatusRowSchema.shape.status.parse(JSON.parse(stored.summary)).primaryColor !== status.primaryColor;
    const since = activityChanged ? new Date().toISOString() : stored?.since ?? null;
    this.ctx.storage.sql.exec('INSERT INTO workspace_statuses(workspace_id,project_id,summary,waiting_json,plan_step_json,since,last_reply,last_reply_source,status_cursor,preview,asked_json,work_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET project_id=excluded.project_id,summary=excluded.summary,waiting_json=excluded.waiting_json,plan_step_json=excluded.plan_step_json,since=excluded.since,last_reply=excluded.last_reply,last_reply_source=excluded.last_reply_source,status_cursor=excluded.status_cursor,preview=excluded.preview,asked_json=excluded.asked_json,work_json=excluded.work_json', workspaceId, projectId, summary, waiting, planStep, since, lastReply, source, cursor, preview, asked, work);
    if (!shown) this.sendStatus(workspaceId);
    if (activityChanged) this.watches.changed();
  }

  /** A workspace's goal as its goal record last reported it (null: it has none): the board's cards show it with the
   * plan step its status sends carry. */
  setWorkspaceGoal(row: { projectId: string; workspaceId: string; goal: WorkspaceGoalHead | null }): void {
    this.words.changed(row.projectId, row.workspaceId);
    const stored = this.ctx.storage.sql.exec<{ goal_json: string }>('SELECT goal_json FROM workspace_goals WHERE workspace_id=?', row.workspaceId).toArray()[0]?.goal_json ?? null;
    const goal = row.goal === null ? null : JSON.stringify(WorkspaceGoalHeadSchema.parse(row.goal));
    if (stored === goal) return;
    if (goal === null) this.ctx.storage.sql.exec('DELETE FROM workspace_goals WHERE workspace_id=?', row.workspaceId);
    else this.ctx.storage.sql.exec('INSERT INTO workspace_goals(workspace_id,project_id,goal_json) VALUES(?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET project_id=excluded.project_id,goal_json=excluded.goal_json', row.workspaceId, row.projectId, goal);
    this.sendStatus(row.workspaceId);
  }

  /** The title of a workspace's Review Guide, as its newest revision has it: the Inbox names the review by it. */
  setWorkspaceGuide({ projectId, workspaceId, title }: { projectId: string; workspaceId: string; title: string }): void {
    this.words.changed(projectId, workspaceId);
    if (this.ctx.storage.sql.exec<{ title: string }>('SELECT title FROM workspace_guides WHERE workspace_id=?', workspaceId).toArray()[0]?.title === title) return;
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO workspace_guides(workspace_id,project_id,title) VALUES(?,?,?)', workspaceId, projectId, title);
    this.sendStatus(workspaceId);
  }

  /** The newest picture made in a workspace. The tabs get it with the row's next change: while its agent makes pictures
   * its turn goes on, and that turn's end is one. */
  setWorkspacePicture({ projectId, workspaceId, picture }: { projectId: string; workspaceId: string; picture: WorkspacePicture }): void {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO workspace_pictures(workspace_id,project_id,picture_json) VALUES(?,?,?)', workspaceId, projectId, JSON.stringify(workspacePictureSchema.parse(picture)));
  }

  /** Every open pull request linked to a workspace of a project, by workspace: the rows of those that changed are sent. */
  setProjectPulls({ projectId, pulls }: { projectId: string; pulls: Readonly<Record<string, readonly WorkspacePull[]>> }): void {
    const sql = this.ctx.storage.sql, stored = new Map(sql.exec<{ workspace_id: string; pulls_json: string }>('SELECT workspace_id,pulls_json FROM workspace_pulls WHERE project_id=?', projectId).toArray().map((row) => [row.workspace_id, row.pulls_json]));
    for (const [workspaceId, open] of Object.entries(pulls)) {
      const now = JSON.stringify(open), before = stored.get(workspaceId);
      stored.delete(workspaceId);
      if (now === before) continue;
      sql.exec('INSERT OR REPLACE INTO workspace_pulls(workspace_id,project_id,pulls_json) VALUES(?,?,?)', workspaceId, projectId, now);
      this.sendStatus(workspaceId);
    }
    for (const workspaceId of stored.keys()) {
      sql.exec('DELETE FROM workspace_pulls WHERE workspace_id=?', workspaceId);
      this.sendStatus(workspaceId);
    }
  }

  /** Files were deleted from a workspace's drive: a picture among them is shown no more. */
  dropWorkspacePicture({ workspaceId, urls }: { workspaceId: string; urls: readonly string[] }): void {
    const stored = this.ctx.storage.sql.exec<{ url: string }>("SELECT json_extract(picture_json,'$.url') AS url FROM workspace_pictures WHERE workspace_id=?", workspaceId).toArray()[0];
    if (!stored || !urls.includes(stored.url)) return;
    this.ctx.storage.sql.exec('DELETE FROM workspace_pictures WHERE workspace_id=?', workspaceId);
    this.sendStatus(workspaceId);
  }

  /** A workspace's holders changed: its status row goes to the tabs (`sendStatus`), and a `settings` notice naming it to
   * the machines, whose checkouts of it apply its new first holder's Git profile (`runtime.repository.originAccess`). One
   * that somebody drives is no longer what someone who left was driving. The workspace notes its commits and who held it
   * until now (without those who `joined`, with those who `left`), so that a review knows whose a file's change is; it
   * settles once that is noted, since what whoever holds it now commits before would count as those people's. A workspace
   * that doesn't answer holds nobody up for longer than `HAND_NOTED_MS`. */
  private async sendHolders(workspaceId: string, { joined = [], left = [] }: { joined?: readonly string[]; left?: readonly string[] }): Promise<void> {
    this.ctx.storage.sql.exec('UPDATE left_handles SET settled=1 WHERE workspace_id=? AND settled=0 AND EXISTS (SELECT 1 FROM workspace_handles h WHERE h.workspace_id=left_handles.workspace_id)', workspaceId);
    this.sendStatus(workspaceId);
    this.sendWaits();
    this.watches.changed();
    this.ctx.waitUntil(notifyMachines(this.env, 'all', ['settings'], { workspaceId }));
    const before = [...new Set([...this.handleHolders(workspaceId).map((holder) => holder.principalId).filter((principalId) => !joined.includes(principalId)), ...left])];
    const noted = accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspaceId}`).reviewHandMoved(before).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'review_hand_failed', workspaceId, message: error instanceof Error ? error.message : String(error) }));
    });
    this.ctx.waitUntil(noted);
    await Promise.race([noted, scheduler.wait(HAND_NOTED_MS)]);
  }

  /** Who asks for a handle, who is asked, or what somebody put off changed: every page reads its own (`workspaceWaits`). */
  private sendWaits(): void {
    this.liveNotices([{ ...accountLiveKey('waits'), version: Date.now() }]);
  }

  /** Sends a workspace's row, as the tabs read it, to every open tab whose person sees its project. A workspace with no
   * row (unreported, and its last holder let go) is sent as unreported with no holders, so tabs drop the holders they
   * showed; one the directory does not place sends nothing. A socket admitted under an earlier attachment version names
   * no person and gets none. */
  private sendStatus(workspaceId: string): void {
    const located = this.ctx.storage.sql.exec<{ project_id: string }>('SELECT project_id FROM workspace_projects WHERE workspace_id=?', workspaceId).toArray()[0];
    const row = this.statusRows(workspaceId)[0] ?? (located ? { projectId: located.project_id, workspaceId, status: emptyWorkspaceStatus } : undefined);
    if (!row) return;
    const message = JSON.stringify({ type: 'status', ...row });
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const viewer = socketViewer(socket);
      if (!viewer || (viewer.accountRole !== 'owner' && !this.memberships(viewer.principalId).has(row.projectId))) continue;
      try { socket.send(message); } catch { /* A reconnecting tab reads every row again. */ }
    }
  }

  /** A secret `name` was saved, for `projectId` or for the team (null): in the background, each workspace there whose
   * setup stopped for want of it runs that setup again (`SpaceAuthority.runParkedSetup`), whoever holds the workspace.
   * One that fails is logged, and says so on its step; the others still run. */
  secretSaved(input: { projectId: string | null; name: string }): void {
    const rows = this.ctx.storage.sql.exec<{ workspace_id: string; project_id: string; waiting_json: string }>('SELECT workspace_id,project_id,waiting_json FROM workspace_statuses WHERE waiting_json IS NOT NULL AND (? IS NULL OR project_id=?)', input.projectId, input.projectId).toArray();
    const stopped = rows.flatMap(({ workspace_id: workspaceId, project_id: projectId, waiting_json: waiting }) => [...new Set(WorkspaceWaitingSchema.parse(JSON.parse(waiting)).items.flatMap((item) => item.kind === 'setup-failed' && missingSecret(item.title) === input.name ? [item.machineId] : []))]
      .map((machineId) => ({ projectId, workspaceId, machineId })));
    for (const place of stopped) {
      this.ctx.waitUntil(accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${place.workspaceId}`).runParkedSetup(place).catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'secret_setup_failed', ...place, message: error instanceof Error ? error.message : String(error) }));
      }));
    }
  }

  /** A workspace's newest journal entries, as its journal reports them after each entry: the project agent's board reads
   * them here, never from the workspace. */
  setWorkspaceJournal(row: { projectId: string; workspaceId: string; journal: readonly WorkspaceJournalLine[] }): void {
    const journal = JSON.stringify(WorkspaceJournalLinesSchema.parse(row.journal));
    this.ctx.storage.sql.exec('INSERT INTO workspace_journals(workspace_id,project_id,journal_json) VALUES(?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET project_id=excluded.project_id,journal_json=excluded.journal_json', row.workspaceId, row.projectId, journal);
  }

  private statusSeed: Promise<void> | null = null;
  /** One-time: rows for workspaces whose status was stored before the socket object kept them. */
  private async seedWorkspaceStatuses(): Promise<void> {
    if (this.ctx.storage.sql.exec("SELECT value FROM directory_metadata WHERE name='statuses'").toArray().length) return;
    this.statusSeed ??= (async () => {
      const workspaces = this.ctx.storage.sql.exec<{ workspace_id: string; project_id: string }>('SELECT workspace_id,project_id FROM workspace_projects').toArray();
      await Promise.all(workspaces.map(async ({ workspace_id: workspaceId, project_id: projectId }) => {
        const status = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspaceId}`).publishedStatus();
        if (status && !this.ctx.storage.sql.exec('SELECT 1 FROM workspace_statuses WHERE workspace_id=?', workspaceId).toArray().length) {
          this.ctx.storage.sql.exec('INSERT INTO workspace_statuses(workspace_id,project_id,summary) VALUES(?,?,?)', workspaceId, projectId, JSON.stringify(status));
        }
      }));
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO directory_metadata(name,value) VALUES('statuses',1)");
    })().finally(() => { this.statusSeed = null; });
    await this.statusSeed;
  }

  /** One project's stored status rows, by workspace: each status, its open items, since when its activity is what it
   * is, and its main agent's latest message. The project view and the project agent's board read these, never the
   * workspaces. */
  async projectWorkspaceStatuses(projectId: string): Promise<Record<string, { status: WorkspaceStatusRow['status']; waiting: WorkspaceWaiting; since: string | null; lastReply: string | null; lastReplySource: WorkspaceReport['lastReplySource'] }>> {
    await this.seedWorkspaceStatuses();
    const rows = this.ctx.storage.sql.exec<{ workspace_id: string; summary: string; waiting_json: string | null; since: string | null; last_reply: string | null; last_reply_source: string | null }>('SELECT workspace_id,summary,waiting_json,since,last_reply,last_reply_source FROM workspace_statuses WHERE project_id=?', projectId).toArray();
    return Object.fromEntries(rows.map(row => [row.workspace_id, {
      status: workspaceStatusRowSchema.shape.status.parse(JSON.parse(row.summary)),
      waiting: WorkspaceWaitingSchema.nullable().parse(JSON.parse(row.waiting_json ?? 'null')) ?? emptyWaiting,
      since: row.since,
      lastReply: row.last_reply,
      lastReplySource: WorkspaceReportSchema.shape.lastReplySource.parse(JSON.parse(row.last_reply_source ?? 'null')),
    }]));
  }

  /** One project's newest journal entries, by workspace, as each workspace's journal last reported them. */
  projectWorkspaceJournals(projectId: string): Record<string, WorkspaceJournalLine[]> {
    const rows = this.ctx.storage.sql.exec<{ workspace_id: string; journal_json: string }>('SELECT workspace_id,journal_json FROM workspace_journals WHERE project_id=?', projectId).toArray();
    return Object.fromEntries(rows.map(row => [row.workspace_id, WorkspaceJournalLinesSchema.parse(JSON.parse(row.journal_json))]));
  }

  /** Status rows as the tabs read them, every row or one workspace's: the goal joins the plan step of its status. A held
   * workspace that has not reported a status yet has a row too, with the unreported status, so its holders reach the
   * tabs. */
  private statusRows(workspaceId?: string): WorkspaceStatusRow[] {
    const gone = new Set(this.ctx.storage.sql.exec<{ who: string }>("SELECT principal_id || ' ' || project_id AS who FROM gone_people").toArray().map(({ who }) => who));
    const reported = workspaceId === undefined ? '' : ' WHERE s.workspace_id=?';
    const held = workspaceId === undefined ? '' : ' AND p.workspace_id=?';
    const holdersOf = (column: string) => `(SELECT json_group_array(principal_id) FROM (SELECT h.principal_id FROM workspace_handles h WHERE h.workspace_id=${column} ORDER BY h.since,h.principal_id)) AS holders_json`;
    return this.ctx.storage.sql.exec<{ workspace_id: string; project_id: string; summary: string | null; preview: string | null; waiting_json: string | null; plan_step_json: string | null; since: string | null; asked_json: string | null; work_json: string | null; goal_json: string | null; guide: string | null; picture_json: string | null; pulls_json: string | null; holders_json: string }>(
      `SELECT s.workspace_id,s.project_id,s.summary,s.preview,s.waiting_json,s.plan_step_json,s.since,s.asked_json,s.work_json,g.goal_json,(SELECT title FROM workspace_guides w WHERE w.workspace_id=s.workspace_id) AS guide,(SELECT picture_json FROM workspace_pictures w WHERE w.workspace_id=s.workspace_id) AS picture_json,(SELECT pulls_json FROM workspace_pulls w WHERE w.workspace_id=s.workspace_id) AS pulls_json,${holdersOf('s.workspace_id')}
       FROM workspace_statuses s LEFT JOIN workspace_goals g ON g.workspace_id=s.workspace_id${reported}
       UNION ALL
       SELECT p.workspace_id,p.project_id,NULL,NULL,NULL,NULL,NULL,NULL,NULL,g.goal_json,NULL,NULL,NULL,${holdersOf('p.workspace_id')}
       FROM workspace_projects p LEFT JOIN workspace_goals g ON g.workspace_id=p.workspace_id
       WHERE EXISTS (SELECT 1 FROM workspace_handles h WHERE h.workspace_id=p.workspace_id) AND NOT EXISTS (SELECT 1 FROM workspace_statuses s WHERE s.workspace_id=p.workspace_id)${held}`,
      ...(workspaceId === undefined ? [] : [workspaceId, workspaceId])).toArray()
      .map(row => {
        const holders = z.array(z.string()).parse(JSON.parse(row.holders_json));
        const shown = workspaceStatusRowSchema.parse({
          projectId: row.project_id, workspaceId: row.workspace_id, status: row.summary === null ? emptyWorkspaceStatus : JSON.parse(row.summary), preview: row.preview, waiting: JSON.parse(row.waiting_json ?? 'null'), since: row.since, asked: JSON.parse(row.asked_json ?? 'null'), guide: row.guide, work: JSON.parse(row.work_json ?? 'null'), picture: JSON.parse(row.picture_json ?? 'null'), pulls: JSON.parse(row.pulls_json ?? '[]'),
          goal: row.goal_json === null ? null : { ...JSON.parse(row.goal_json), step: JSON.parse(row.plan_step_json ?? 'null') },
          ...(holders.length > 0 ? { holders } : {}),
        });
        for (const item of shown.waiting?.items ?? []) {
          if (item.kind === 'ask' && item.automation?.setUpBy && (gone.has(`${item.automation.setUpBy} `) || gone.has(`${item.automation.setUpBy} ${row.project_id}`))) item.automation.setUpBy = null;
        }
        return shown;
      });
  }

  /** A workspace's handle holders, oldest first. */
  private handleHolders(workspaceId: string): WorkspaceHandle['holders'] {
    return this.ctx.storage.sql.exec<{ principal_id: string; since: number; via: string; by: string | null }>('SELECT principal_id,since,via,by FROM workspace_handles WHERE workspace_id=? ORDER BY since,principal_id', workspaceId).toArray()
      .map((row) => ({ principalId: row.principal_id, since: new Date(row.since).toISOString(), via: HandleViaSchema.parse(row.via), by: row.by }));
  }

  /** A workspace's open handle requests, oldest first; one past its expiry reads as expired, so it is not listed. */
  private handleRequests(workspaceId: string): HandleRequest[] {
    return this.ctx.storage.sql.exec<{ request_id: string; requester: string; note: string; created_at: number; expires_at: number }>(
      "SELECT request_id,requester,note,created_at,expires_at FROM handle_requests WHERE workspace_id=? AND state='open' AND expires_at>? ORDER BY created_at,request_id", workspaceId, Date.now(),
    ).toArray().map((row) => ({ requestId: row.request_id, requester: row.requester, note: row.note, createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString() }));
  }

  private handleOf(workspaceId: string, projectId: string): WorkspaceHandle {
    return { workspaceId, projectId, holders: this.handleHolders(workspaceId), requests: this.handleRequests(workspaceId) };
  }

  /** Those of `ids` the team still has: each one's name, project, state and who holds it, oldest holder first. */
  async namedWorkspaces(ids: readonly string[]): Promise<Array<{ id: string; projectId: string; name: string; archived: boolean; holders: string[] }>> {
    return (await this.directorySnapshot()).workspaces.filter(workspace => ids.includes(workspace.id))
      .map(({ id, projectId, name, lifecycle }) => ({ id, projectId, name, archived: lifecycle === 'archived', holders: this.handleHolders(id).map(({ principalId }) => principalId) }));
  }

  /** Who holds a workspace's handle and its open requests; null for a workspace the directory does not place or one in
   * a project `viewer` is not in. */
  workspaceHandle(workspaceId: string, viewer: ProjectViewer): WorkspaceHandle | null {
    const projectId = this.locateWorkspace(workspaceId, viewer);
    return projectId === null ? null : this.handleOf(workspaceId, projectId);
  }

  private workspaceProject(workspaceId: string): string {
    const projectId = this.ctx.storage.sql.exec<{ project_id: string }>('SELECT project_id FROM workspace_projects WHERE workspace_id=?', workspaceId).toArray()[0]?.project_id;
    if (projectId === undefined) throw new Error(`Workspace ${workspaceId} is not in this team`);
    return projectId;
  }

  /** A workspace's handle as driving reads it: its project, the viewer's access there, its holders' ids and whether
   * its holder was seeded. Null for a workspace the index does not place or one in a project the viewer is not in. */
  drivingHandle(workspaceId: string, viewer: ProjectViewer): { projectId: string; access: ProjectAccess; holders: string[]; seeded: boolean } | null {
    const projectId = this.locateWorkspace(workspaceId, viewer);
    if (projectId === null) return null;
    const seeded = this.ctx.storage.sql.exec('SELECT 1 FROM handle_seeds WHERE workspace_id=?', workspaceId).toArray().length > 0;
    return { projectId, access: this.projectAccess(viewer, projectId), holders: this.handleHolders(workspaceId).map((holder) => holder.principalId), seeded };
  }

  /** Seeds a workspace's holder the first time the handle is enforced on it (Q-H1): `principalId`, its last person to
   * prompt in the seed window, claims it when no one holds it; null leaves it free. A workspace already seeded is left
   * as it is. Answers its holders' ids. */
  async seedHandle(input: { workspaceId: string; principalId: string | null }): Promise<string[]> {
    const projectId = this.workspaceProject(input.workspaceId);
    const claimed = this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.sql.exec('INSERT INTO handle_seeds(workspace_id,seeded_at) VALUES(?,?) ON CONFLICT(workspace_id) DO NOTHING', input.workspaceId, Date.now()).rowsWritten === 0) return false;
      if (input.principalId === null || this.handleHolders(input.workspaceId).length > 0) return false;
      this.ctx.storage.sql.exec("INSERT INTO workspace_handles(workspace_id,project_id,principal_id,since,via,by) VALUES(?,?,?,?,'claim',NULL)", input.workspaceId, projectId, input.principalId, Date.now());
      return true;
    });
    const holders = this.handleHolders(input.workspaceId).map((holder) => holder.principalId);
    if (claimed && input.principalId !== null) await this.sendHolders(input.workspaceId, { joined: [input.principalId] });
    return holders;
  }

  /** Gives `principalId` the handle of a free workspace (`via` `created`: they created it, Q-H2), and sends its status
   * row. A held workspace is left as it is and answered `held` with its holders. The caller has checked the role; free
   * or held is decided in this one step, so two claims never both win. */
  async claimHandle(input: { workspaceId: string; principalId: string; via: 'claim' | 'created' }): Promise<{ status: 'claimed' | 'held'; handle: WorkspaceHandle }> {
    const projectId = this.workspaceProject(input.workspaceId);
    if (this.handleHolders(input.workspaceId).length > 0) return { status: 'held', handle: this.handleOf(input.workspaceId, projectId) };
    this.ctx.storage.sql.exec('INSERT INTO workspace_handles(workspace_id,project_id,principal_id,since,via,by) VALUES(?,?,?,?,?,NULL)', input.workspaceId, projectId, input.principalId, Date.now(), input.via);
    const handle = this.handleOf(input.workspaceId, projectId);
    await this.sendHolders(input.workspaceId, { joined: [input.principalId] });
    return { status: 'claimed', handle };
  }

  /** `principalId` lets go of a workspace's handle; `released` false when they did not hold it. When no one holds it
   * any more, its open requests are cancelled (Q-H8). Sends its status row when it changed. */
  async releaseHandle(input: { workspaceId: string; principalId: string }): Promise<{ released: boolean; handle: WorkspaceHandle }> {
    const projectId = this.workspaceProject(input.workspaceId);
    const released = this.ctx.storage.transactionSync(() => {
      const gone = this.ctx.storage.sql.exec('DELETE FROM workspace_handles WHERE workspace_id=? AND principal_id=? RETURNING principal_id', input.workspaceId, input.principalId).toArray().length > 0;
      if (gone && this.handleHolders(input.workspaceId).length === 0) {
        this.ctx.storage.sql.exec("UPDATE handle_requests SET state='cancelled',decided_at=? WHERE workspace_id=? AND state='open'", Date.now(), input.workspaceId);
      }
      return gone;
    });
    if (released) await this.sendHolders(input.workspaceId, { left: [input.principalId] });
    return { released, handle: this.handleOf(input.workspaceId, projectId) };
  }

  /** `principalId` takes over a held workspace: every holder lets go and they become its only holder (`via`
   * `takeover`), and their own open request for it closes. `free` and `holder` (they hold it already) change nothing;
   * the caller has checked the role. Answers who let go, and sends the status row when it changed. */
  async takeOverHandle(input: { workspaceId: string; principalId: string }): Promise<{ status: 'taken' | 'free' | 'holder'; replaced: string[]; handle: WorkspaceHandle }> {
    const projectId = this.workspaceProject(input.workspaceId);
    const outcome = this.ctx.storage.transactionSync(() => {
      const holders = this.handleHolders(input.workspaceId).map((holder) => holder.principalId);
      if (holders.length === 0) return { status: 'free' as const, replaced: [] };
      if (holders.includes(input.principalId)) return { status: 'holder' as const, replaced: [] };
      const now = Date.now();
      this.ctx.storage.sql.exec('DELETE FROM workspace_handles WHERE workspace_id=?', input.workspaceId);
      this.ctx.storage.sql.exec("INSERT INTO workspace_handles(workspace_id,project_id,principal_id,since,via,by) VALUES(?,?,?,?,'takeover',NULL)", input.workspaceId, projectId, input.principalId, now);
      this.ctx.storage.sql.exec("UPDATE handle_requests SET state='cancelled',decided_at=? WHERE workspace_id=? AND requester=? AND state='open'", now, input.workspaceId, input.principalId);
      return { status: 'taken' as const, replaced: holders };
    });
    if (outcome.status === 'taken') await this.sendHolders(input.workspaceId, { joined: [input.principalId], left: outcome.replaced });
    return { ...outcome, handle: this.handleOf(input.workspaceId, projectId) };
  }

  /** `by` gives `principalId` a workspace's handle alongside any holders (`via` `assign`), and their open request for it
   * closes. `holder` (they hold it already) changes nothing; the caller has checked both roles. Sends the status row
   * when it changed. */
  async assignHandle(input: { workspaceId: string; principalId: string; by: string }): Promise<{ status: 'assigned' | 'holder'; handle: WorkspaceHandle }> {
    const projectId = this.workspaceProject(input.workspaceId);
    const status = this.ctx.storage.transactionSync(() => {
      if (this.handleHolders(input.workspaceId).some((holder) => holder.principalId === input.principalId)) return 'holder' as const;
      const now = Date.now();
      this.ctx.storage.sql.exec("INSERT INTO workspace_handles(workspace_id,project_id,principal_id,since,via,by) VALUES(?,?,?,?,'assign',?)", input.workspaceId, projectId, input.principalId, now, input.by);
      this.ctx.storage.sql.exec("UPDATE handle_requests SET state='cancelled',decided_at=? WHERE workspace_id=? AND requester=? AND state='open'", now, input.workspaceId, input.principalId);
      return 'assigned' as const;
    });
    const handle = this.handleOf(input.workspaceId, projectId);
    if (status === 'assigned') await this.sendHolders(input.workspaceId, { joined: [input.principalId] });
    return { status, handle };
  }

  /** `principalId` asks a workspace's holders for its handle. `free`, `holder` and `already-asked` (they have an open
   * request) change nothing; the caller has checked the role. A new request expires `HANDLE_REQUEST_TTL_MS` later. */
  askHandle(input: { workspaceId: string; principalId: string; note: string }): { status: 'asked' | 'free' | 'holder' | 'already-asked'; handle: WorkspaceHandle; requestId: string | null } {
    const projectId = this.workspaceProject(input.workspaceId);
    const now = Date.now();
    const outcome = this.ctx.storage.transactionSync(() => {
      const holders = this.handleHolders(input.workspaceId);
      if (holders.length === 0) return { status: 'free' as const, requestId: null };
      if (holders.some((holder) => holder.principalId === input.principalId)) return { status: 'holder' as const, requestId: null };
      if (this.handleRequests(input.workspaceId).some((request) => request.requester === input.principalId)) return { status: 'already-asked' as const, requestId: null };
      const requestId = crypto.randomUUID();
      this.ctx.storage.sql.exec("INSERT INTO handle_requests(request_id,workspace_id,project_id,requester,note,created_at,expires_at,state) VALUES(?,?,?,?,?,?,?,'open')",
        requestId, input.workspaceId, projectId, input.principalId, input.note, now, now + HANDLE_REQUEST_TTL_MS);
      return { status: 'asked' as const, requestId };
    });
    if (outcome.status === 'asked') this.sendWaits();
    return { ...outcome, handle: this.handleOf(input.workspaceId, projectId) };
  }

  /** A decider answers an open request of a workspace in the place of `holder`: themself, or a bot holder they sponsor
   * (the caller has checked that). `add` gives the asker the handle alongside the holders, `hand-over` lets `holder` go
   * and gives it to the asker, `decline` changes no holders. `missing`: no open request by that id in the workspace
   * (decided, expired or cancelled); `not-holder`: `holder` does not hold it. Sends the status row when the holders
   * changed. */
  async decideHandleRequest(input: { workspaceId: string; requestId: string; principalId: string; holder: string; mode: 'add' | 'hand-over' | 'decline' }):
    Promise<{ status: 'decided'; requester: string; handle: WorkspaceHandle } | { status: 'missing' | 'not-holder'; handle: WorkspaceHandle }> {
    const projectId = this.workspaceProject(input.workspaceId);
    const outcome = this.ctx.storage.transactionSync(() => {
      const request = this.handleRequests(input.workspaceId).find((candidate) => candidate.requestId === input.requestId);
      if (request === undefined) return { status: 'missing' as const };
      if (!this.handleHolders(input.workspaceId).some((holder) => holder.principalId === input.holder)) return { status: 'not-holder' as const };
      const now = Date.now();
      if (input.mode === 'hand-over') this.ctx.storage.sql.exec('DELETE FROM workspace_handles WHERE workspace_id=? AND principal_id=?', input.workspaceId, input.holder);
      if (input.mode !== 'decline') {
        this.ctx.storage.sql.exec("INSERT INTO workspace_handles(workspace_id,project_id,principal_id,since,via,by) VALUES(?,?,?,?,'accept',?) ON CONFLICT(workspace_id,principal_id) DO NOTHING",
          input.workspaceId, projectId, request.requester, now, input.principalId);
      }
      this.ctx.storage.sql.exec('UPDATE handle_requests SET state=?,mode=?,decided_by=?,decided_at=? WHERE request_id=?',
        input.mode === 'decline' ? 'declined' : 'accepted', input.mode === 'decline' ? null : input.mode, input.principalId, now, input.requestId);
      return { status: 'decided' as const, requester: request.requester };
    });
    const handle = this.handleOf(input.workspaceId, projectId);
    if (outcome.status === 'decided') {
      if (input.mode === 'decline') this.sendWaits(); else await this.sendHolders(input.workspaceId, { joined: [outcome.requester], left: input.mode === 'hand-over' ? [input.holder] : [] });
    }
    return { ...outcome, handle };
  }

  /** What waits in `viewer`'s own workspaces beside their status rows (`WorkspaceWaitsCodec`): open requests for the
   * handle where one of `answersFor` (the viewer, and the bots they sponsor) holds it, and what the viewer put off, in
   * the projects they see. */
  workspaceWaits(viewer: ProjectViewer, answersFor: readonly string[]): { requests: (HandleRequest & { workspaceId: string; projectId: string })[]; later: WorkspaceWaits['later'] } {
    const { sql } = this.ctx.storage, projects = viewer.accountRole === 'owner' ? null : this.memberships(viewer.principalId);
    const requests = sql.exec<{ request_id: string; workspace_id: string; project_id: string; requester: string; note: string; created_at: number; expires_at: number }>(
      "SELECT request_id,workspace_id,project_id,requester,note,created_at,expires_at FROM handle_requests r WHERE state='open' AND expires_at>? AND EXISTS(SELECT 1 FROM workspace_handles h WHERE h.workspace_id=r.workspace_id AND h.principal_id IN (SELECT value FROM json_each(?))) ORDER BY created_at,request_id",
      Date.now(), JSON.stringify(answersFor),
    ).toArray();
    const later = sql.exec<{ workspace_id: string; project_id: string; until: number | null; since: string | null; at: number }>('SELECT l.workspace_id,p.project_id,until,since,at FROM workspace_later l JOIN workspace_projects p USING(workspace_id) WHERE principal_id=? ORDER BY at,l.workspace_id', viewer.principalId).toArray();
    const seen = ({ project_id: projectId }: { project_id: string }): boolean => projects === null || projects.has(projectId);
    return {
      requests: requests.filter(seen).map((row) => ({ requestId: row.request_id, workspaceId: row.workspace_id, projectId: row.project_id, requester: row.requester, note: row.note, createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString() })),
      later: later.filter(seen).map((row) => ({ workspaceId: row.workspace_id, until: row.until === null ? null : new Date(row.until).toISOString(), since: row.since, at: new Date(row.at).toISOString() })),
    };
  }

  /** Puts a workspace off in `viewer`'s own Board, or brings it back (null); false for one they cannot see. */
  putOffWorkspace(viewer: ProjectViewer, workspaceId: string, later: { until: number | null; since: string | null } | null): boolean {
    if (this.locateWorkspace(workspaceId, viewer) === null) return false;
    if (later) this.ctx.storage.sql.exec('INSERT OR REPLACE INTO workspace_later(principal_id,workspace_id,until,since,at) VALUES(?,?,?,?,?)', viewer.principalId, workspaceId, later.until, later.since, Date.now());
    else this.ctx.storage.sql.exec('DELETE FROM workspace_later WHERE principal_id=? AND workspace_id=?', viewer.principalId, workspaceId);
    this.sendWaits();
    return true;
  }

  /** Keeps a workspace's review as the lists show it; every page reads its own again when it changed. */
  workspaceReviewed(workspaceId: string, review: ReviewSummary): void {
    const projectId = this.workspaceProject(workspaceId), json = JSON.stringify(ReviewSummarySchema.parse(review));
    const kept = this.ctx.storage.sql.exec<{ review_json: string }>('SELECT review_json FROM workspace_reviews WHERE workspace_id=?', workspaceId).toArray()[0];
    if (kept?.review_json === json) return;
    this.words.changed(projectId, workspaceId);
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO workspace_reviews(workspace_id,project_id,review_json) VALUES(?,?,?)', workspaceId, projectId, json);
    this.sendWaits();
  }

  /** The reviews `viewer` is asked for and those of workspaces they hold, in the projects they see. Who left the team or
   * the project is asked no more. */
  workspaceReviews(viewer: ProjectViewer): (ReviewSummary & { workspaceId: string; projectId: string })[] {
    const { sql } = this.ctx.storage, projects = viewer.accountRole === 'owner' ? null : this.memberships(viewer.principalId);
    const held = new Set(sql.exec<{ workspace_id: string }>('SELECT workspace_id FROM workspace_handles WHERE principal_id=?', viewer.principalId).toArray().map((row) => row.workspace_id));
    const gone = new Set(sql.exec<{ who: string }>("SELECT principal_id || ' ' || project_id AS who FROM gone_people").toArray().map(({ who }) => who));
    return sql.exec<{ workspace_id: string; project_id: string; review_json: string }>('SELECT r.workspace_id,p.project_id,r.review_json FROM workspace_reviews r JOIN workspace_projects p USING(workspace_id) ORDER BY r.workspace_id').toArray().flatMap((row) => {
      if (projects !== null && !projects.has(row.project_id)) return [];
      const review = ReviewSummarySchema.parse(JSON.parse(row.review_json));
      const people = review.people.filter(({ principalId }) => !gone.has(`${principalId} `) && !gone.has(`${principalId} ${row.project_id}`));
      return people.length && (held.has(row.workspace_id) || people.some(({ principalId }) => principalId === viewer.principalId)) ? [{ ...review, people, workspaceId: row.workspace_id, projectId: row.project_id }] : [];
    });
  }

  /** Every status row of the projects one view shows. */
  private visibleStatusRows(view: DirectoryView): WorkspaceStatusRow[] {
    const shown = view.projects;
    const rows = this.statusRows();
    return shown === null ? rows : rows.filter((row) => shown.has(row.projectId));
  }

  /** A project's automation counts, newest runs and what is paused for somebody who left, pushed by its automations
   * object on every change; `day` is the UTC day `failedToday` counts. */
  setAutomationSummary(input: { summary: AutomationProjectSummary; day: number; runs: AutomationRunRecord[]; paused: PausedForLeaver[] }): void {
    const { summary, day } = input;
    const { sql } = this.ctx.storage;
    if (!sql.exec('SELECT 1 FROM user_projects WHERE project_id=?', summary.projectId).toArray().length) return;
    const runs = JSON.stringify(z.array(AutomationRunRecordSchema).parse(input.runs));
    const before = sql.exec<{ paused_json: string }>('SELECT paused_json FROM automation_summaries WHERE project_id=?', summary.projectId).toArray()[0]?.paused_json ?? '[]';
    const paused = JSON.stringify(z.array(PausedForLeaverSchema).parse(input.paused));
    sql.exec(`INSERT INTO automation_summaries(project_id,total,on_count,proposed,working,queued,failed_today,failed_day,runs_json,paused_json) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET total=excluded.total,on_count=excluded.on_count,proposed=excluded.proposed,working=excluded.working,queued=excluded.queued,failed_today=excluded.failed_today,failed_day=excluded.failed_day,runs_json=excluded.runs_json,paused_json=excluded.paused_json`,
    summary.projectId, summary.total, summary.on, summary.proposed, summary.working, summary.queued, summary.failedToday, day, runs, paused);
    if (paused !== before) this.liveNotices([{ ...accountLiveKey('needs-you'), version: Date.now() }]);
  }

  /** The automation counts of every project `viewer` sees, and the newest runs across them, from the pushed rows alone:
   * no project's automations object opens. Failures counted on an earlier UTC day read as none today. */
  automationOverview(viewer: ProjectViewer, limit: number): { projects: AutomationProjectSummary[]; runs: AutomationRunView[] } {
    const today = utcDay(Date.now());
    const stored = this.ctx.storage.sql.exec<{ project_id: string; total: number; on_count: number; proposed: number; working: number; queued: number; failed_today: number; failed_day: number; runs_json: string }>('SELECT * FROM automation_summaries ORDER BY project_id').toArray();
    const memberOf = viewer.accountRole === 'owner' ? null : this.memberships(viewer.principalId);
    const rows = memberOf === null ? stored : stored.filter((row) => memberOf.has(row.project_id));
    return {
      projects: rows.map(row => ({ projectId: row.project_id, total: row.total, on: row.on_count, proposed: row.proposed, working: row.working, queued: row.queued, failedToday: row.failed_day === today ? row.failed_today : 0 })),
      runs: rows.flatMap(row => z.array(AutomationRunRecordSchema).parse(JSON.parse(row.runs_json))).sort((left, right) => right.scheduledFor - left.scheduledFor).slice(0, limit).map(automationRunView),
    };
  }

  /** The automations of `projectIds` that wait for somebody to decide them since who turned them on left, from the pushed
   * rows alone. */
  pausedAutomationsIn(projectIds: readonly string[]): (PausedForLeaver & { projectId: string })[] {
    return this.ctx.storage.sql.exec<{ project_id: string; paused_json: string }>("SELECT project_id,paused_json FROM automation_summaries WHERE paused_json<>'[]' AND project_id IN (SELECT value FROM json_each(?)) ORDER BY project_id", JSON.stringify(projectIds)).toArray()
      .flatMap((row) => z.array(PausedForLeaverSchema).parse(JSON.parse(row.paused_json)).map((automation) => ({ ...automation, projectId: row.project_id })));
  }

  /** The live object: forwards each notice to the tabs watching its key (sockets admitted as user-scoped devices with
   * `rpc.read`). A notice carries no state; the tab refetches through an authorized query. Returns, per notice, how
   * many sockets got it. */
  liveNotices(input: readonly LiveNotice[]): number[] {
    const notices = z.array(liveNoticeSchema).parse(input);
    const watchers = this.ctx.getWebSockets().flatMap((socket) => {
      const attachment = socket.readyState === WebSocket.OPEN ? directoryAttachment(socket) : null;
      return attachment && attachment.live.length > 0 ? [{ socket, live: new Set(attachment.live) }] : [];
    });
    return notices.map((notice) => {
      const hash = liveKeyHash(notice);
      const message = JSON.stringify({ type: 'notice', ...notice } satisfies LiveNoticeMessage);
      let delivered = 0;
      for (const watcher of watchers) {
        if (!watcher.live.has(hash)) continue;
        try { watcher.socket.send(message); delivered++; } catch { /* A closing socket's tab refetches every key when it reconnects. */ }
      }
      return delivered;
    });
  }
  private commit<T>(mutate: () => T): T {
    if (this.committing) return mutate();
    const result = this.ctx.storage.transactionSync(() => {
      this.committing = true;
      try {
        return mutate();
      } finally { this.committing = false; }
    });
    this.broadcastDirectory();
    return result;
  }

  publishDirectory(input: DirectoryPublication): boolean {
    const publication = directoryPublicationSchema.parse(input);
    const accepted = this.ctx.storage.transactionSync(() => {
      const named = publication.source === 'project' ? this.directory.workspacesOf(publication.project.id) : [];
      if (!this.directory.apply(publication)) return false;
      this.committing = true;
      try {
        if (publication.source === 'project') {
          const project = publication.project;
          const deleted = this.ctx.storage.sql.exec('SELECT project_id FROM deleted_projects WHERE project_id=?', project.id).toArray().length > 0;
          if (!deleted) {
            if (project.lifecycle === 'deleting') this.remove(project.id);
            else {
              const current = this.list().find((candidate) => candidate.id === project.id);
              if (!current || project.revision > current.revision) this.put(project);
              // Gone is what the entry before named and this one does not. A workspace neither names was placed as it was
              // made (`createCloudWorkspace`), after this entry was sent.
              const kept = new Set(publication.workspaces.map((workspace) => workspace.id));
              this.ctx.storage.sql.exec('DELETE FROM workspace_projects WHERE project_id=? AND workspace_id IN (SELECT value FROM json_each(?))', project.id, JSON.stringify(named.filter((id) => !kept.has(id))));
              for (const workspace of publication.workspaces) {
                if (workspace.projectId !== project.id) throw new Error('Directory workspace project mismatch');
                this.putWorkspaceLocation(workspace.id, project.id);
              }
            }
          }
        }
        return true;
      } finally { this.committing = false; }
    });
    if (accepted) this.broadcastDirectory();
    return accepted;
  }

  async directorySnapshot(): Promise<AccountDirectorySnapshot> {
    await this.hydrateDirectory();
    return this.directory.snapshot(this.list());
  }

  /** The directory and status rows `viewer`'s directory sockets would receive: their projects, each with their role. */
  async viewerDirectory(viewer: ProjectViewer): Promise<{ directory: AccountDirectorySnapshot; rows: WorkspaceStatusRow[] }> {
    const view = this.directoryView(viewer);
    return { directory: visibleDirectory(await this.directorySnapshot(), view), rows: this.visibleStatusRows(view) };
  }
  /** What a search of `viewer`'s workspaces reads (`searchWorkspaces`): their directory, and each workspace's own words. */
  async searchDirectory(viewer: ProjectViewer): Promise<{ directory: AccountDirectorySnapshot; words: Record<string, SearchWords> }> {
    const directory = visibleDirectory(await this.directorySnapshot(), this.directoryView(viewer));
    return { directory, words: await this.words.of(directory.workspaces.filter((workspace) => workspace.kind === 'worktree' && workspace.lifecycle !== 'deleting')) };
  }

  /** Starts a wait on the board (`waitFor`) and holds for its answer. */
  async openWait(caller: WaitCaller, request: WaitRequest): Promise<WaitReply> {
    await this.hydrateDirectory();
    return this.watches.open(caller, request);
  }
  /** Holds for the answer of a wait of the caller's. */
  async holdWait(handle: string, caller: WaitCaller, callSeconds: number): Promise<WaitReply> {
    await this.hydrateDirectory();
    return this.watches.hold(handle, caller, callSeconds);
  }
  /** Holds for a wait's answer for a request through its link (`wait-link.ts`). */
  async holdWaitLink(id: string, caller: WaitCaller): Promise<WaitReply | { status: 'busy' }> {
    await this.hydrateDirectory();
    return this.watches.holdLink(id, caller);
  }
  cancelWait(handle: string, viewer: ProjectViewer): WaitReply {
    return this.watches.cancel(handle, viewer.principalId);
  }
  /** The automations of a project that start on the board, as its automations object last had them. */
  async setBoardAutomations(projectId: string, automations: readonly BoardAutomation[]): Promise<void> {
    await this.hydrateDirectory();
    this.watches.setAutomations(projectId, automations);
  }
  /** One project's open workspaces, as an automation's script reads them (`ctx.board()`). */
  async projectBoard(projectId: string): Promise<BoardRow[]> {
    await this.hydrateDirectory();
    return this.watches.projectRows(projectId);
  }

  private async hydrateDirectory(): Promise<void> {
    if (this.directory.hydrated()) return;
    if (!this.hydration) {
      this.hydration = (async () => {
        // Only a one-time migration read, never an authority subscription.
        const projects = this.list();
        await Promise.all(projects.map(async (project) => {
          const publication = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${project.id}`).directoryPublication();
          if (!publication) return;
          this.publishDirectory(publication);
          await Promise.all(publication.workspaces.map(async (workspace) => {
            const placement = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspace.id}`).directoryPublication();
            if (placement) this.publishDirectory(placement);
          }));
        }));
        this.publishDirectory(await accountObject(this.env.FLEET_CATALOG, this.env.ACCOUNT_ID).directoryPublication());
        this.directory.finishHydration();
      })().finally(() => { this.hydration = null; });
    }
    await this.hydration;
  }

  /** Reads again the projects whose directory entry was stored before entries carried relations, sending each project's
   * new slice to the open sockets. A project that cannot be read (an authority still on code from before the deploy
   * answers "The RPC receiver does not implement the method", or a publication without relations) stays as it is and is
   * read again when the next socket opens. */
  private async readRelations(): Promise<void> {
    const listed = new Set(this.list().map((project) => project.id));
    const stale = this.directory.projectsWithoutRelations().filter((projectId) => listed.has(projectId));
    await Promise.all(stale.map(async (projectId) => {
      try {
        const publication = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).directoryPublication();
        if (publication) this.publishDirectory(publication);
      } catch (error) {
        console.error(JSON.stringify({ event: 'directory_relations_unread', projectId, message: error instanceof Error ? error.message : String(error) }));
      }
    }));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const error = (code: string, message: string, status: number) => Response.json({ status: 'error', error: { code, message } }, { status, headers: { 'cache-control': 'private, no-store' } });
    if (url.pathname !== '/v1/directory/events') return error('NOT_FOUND', 'Unknown directory endpoint', 404);
    if (request.method !== 'GET') return error('METHOD_NOT_ALLOWED', 'Directory events require GET', 405);
    const upgrading = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
    const origin = request.headers.get('origin');
    if ((upgrading || origin !== null) && origin !== new URL(this.env.ACCOUNT_URL).origin) return error('ORIGIN_REJECTED', 'Directory origin does not own this tenant', 403);
    // A socket's signed GET rides in `Sec-WebSocket-Protocol`; a plain GET (the client's rejection probe) uses the header.
    const offered = upgrading ? socketProtocolProof(request.headers.get('sec-websocket-protocol'), DEVICE_SOCKET_PROTOCOL) : null;
    if (upgrading && !offered) return error('INVALID_DIRECTORY_REQUEST', 'Directory authorization is missing', 400);
    const authorized = await withDeviceAuthority(this.env, (view, now) => view.authorizeRequest({
      header: offered?.proof ?? request.headers.get(RPC_DEVICE_HEADER), method: 'GET', target: url.pathname + url.search,
      body: new Uint8Array(), capabilities: ['rpc.read'], accountScope: true,
    }, now));
    if (authorized.status === 'error') return error(authorized.error.code, authorized.error.message, authorized.error.code === DEVICE_AUTHORITY_UNAVAILABLE ? 503 : 401);
    const denied = accountAccessResponse(await activeAccount(this.env, this.env.ACCOUNT_ID));
    if (denied) return denied;
    if (!upgrading || !offered) return error('UPGRADE_REQUIRED', 'Expected WebSocket', 426);
    await this.hydrateDirectory();
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const { device, principalId, accountRole } = authorized.value;
    const connectedAt = Date.now();
    server.serializeAttachment({ version: DIRECTORY_ATTACHMENT_VERSION, userId: this.env.ACCOUNT_ID, deviceId: device.deviceId, generation: device.generation, principalId, accountRole, live: [], connectedAt, where: null } satisfies DirectorySocketAttachment);
    this.presenceChanged();
    // The device's last use, written at most every five minutes; an object woken from hibernation forgets when it last
    // wrote, so it may write once more.
    if (connectedAt - (this.lastUseWritten.get(device.deviceId) ?? 0) >= LAST_USE_INTERVAL_MS) {
      this.lastUseWritten.set(device.deviceId, connectedAt);
      this.ctx.waitUntil(accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).recordDeviceUse(device.deviceId, connectedAt)
        .catch((failure: unknown) => console.error(JSON.stringify({ event: 'device_use_unrecorded', message: failure instanceof Error ? failure.message : String(failure) }))));
    }
    const view = this.directoryView({ principalId, accountRole });
    const shown = visibleDirectory(this.directory.snapshot(this.list()), view);
    this.seedSlices(view, shown);
    // The whole directory once per socket; later changes arrive one slice at a time.
    await this.sendDirectory(server, [JSON.stringify({ type: 'directory', snapshot: shown } satisfies AccountDirectoryMessage)]);
    await this.seedWorkspaceStatuses();
    // Every status row once per socket; later changes arrive one row at a time.
    server.send(JSON.stringify({ type: 'statuses', rows: this.visibleStatusRows(view) }));
    // After the socket is answered: a project read again arrives as its slice, and one that fails never fails the socket.
    this.ctx.waitUntil(this.readRelations());
    return new Response(null, { status: 101, webSocket: client, headers: { 'sec-websocket-protocol': offered.protocol } });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Client messages are live subscriptions and the workspace the tab shows; identity is server-owned.
    let decoded: unknown = null;
    try { if (typeof message === 'string') decoded = JSON.parse(message); } catch { /* Rejected below. */ }
    const request = liveClientMessageSchema.safeParse(decoded);
    const attachment = directoryAttachment(socket);
    if (!request.success || !attachment) { socket.close(1003, 'Unsupported directory message'); return; }
    if (request.data.type === 'presence') {
      socket.serializeAttachment({ ...attachment, where: request.data.workspace });
      this.presenceChanged();
      return;
    }
    const live = new Set(attachment.live);
    for (const key of request.data.keys) {
      if (request.data.type === 'subscribe') live.add(liveKeyHash(key));
      else live.delete(liveKeyHash(key));
    }
    if (live.size > MAX_LIVE_SUBSCRIPTIONS) { socket.close(1008, 'Too many live subscriptions'); return; }
    socket.serializeAttachment({ ...attachment, live: [...live] });
  }

  webSocketClose(socket: WebSocket): void {
    socket.close();
    this.presenceChanged();
  }
  webSocketError(socket: WebSocket): void {
    socket.close(1011, 'Directory socket failed');
    this.presenceChanged();
  }

  /** When each device's socket last recorded its use in the vault. */
  private readonly lastUseWritten = new Map<string, number>();
  /** Tabs watching `people` read presence again. */
  private presenceChanged(): void {
    this.liveNotices([{ ...accountLiveKey('people'), version: Date.now() }]);
  }

  /**
   * The account's people's presence as `viewer` may see it (TEAMS-DESIGN question 22): a person is online while a
   * directory socket of theirs is open. `viewer` sees full presence for themself and anyone they share a project with
   * (an Owner is in every project): since when, the workspace their newest tab shows when `viewer` sees its project,
   * and `lastSeen` (the vault's last use). Anyone else is limited to online or offline.
   */
  presence(viewer: ProjectViewer, people: readonly { principalId: string; accountRole: AccountRole }[], lastSeen: Readonly<Record<string, number>>): PersonPresence[] {
    const tabs = new Map<string, { since: number; newest: number; where: string | null }>();
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.readyState === WebSocket.OPEN ? directoryAttachment(socket) : null;
      const principalId = attachment ? socketViewer(socket)?.principalId : undefined;
      if (!attachment || principalId === undefined) continue;
      const opened = attachment.connectedAt ?? 0;
      const tab = tabs.get(principalId);
      const newer = !tab || opened >= tab.newest;
      tabs.set(principalId, { since: Math.min(tab?.since ?? opened, opened), newest: newer ? opened : tab.newest, where: newer ? attachment.where : tab.where });
    }
    const mine = viewer.accountRole === 'owner' ? null : new Set(this.memberships(viewer.principalId).keys());
    return people.map((person) => {
      const tab = tabs.get(person.principalId);
      const shared = person.principalId === viewer.principalId || mine === null
        || (person.accountRole === 'owner' ? mine.size > 0 : [...this.memberships(person.principalId).keys()].some((projectId) => mine.has(projectId)));
      if (!shared) return { principalId: person.principalId, online: tab !== undefined, limited: true, since: null, where: null, lastSeen: null };
      const projectId = tab?.where ? this.locateWorkspace(tab.where, viewer) : null;
      const seen = lastSeen[person.principalId];
      return {
        principalId: person.principalId, online: tab !== undefined, limited: false,
        since: tab && tab.since > 0 ? new Date(tab.since).toISOString() : null,
        where: projectId !== null && tab?.where ? { projectId, workspaceId: tab.where } : null,
        lastSeen: seen === undefined ? null : new Date(seen).toISOString(),
      };
    });
  }

  /** The directory slices last sent to each group of sockets (`DirectoryView.key`), by slice key: a change sends a
   * group only the slices whose content differs. The Owner's are kept with no Owner's tab open, as they were before
   * people saw different projects; another group's are dropped once it has no sockets. */
  private readonly sentSlices = new Map<string, Map<string, string>>();
  private broadcastDirectory(): void {
    const directory = this.directory.snapshot(this.list());
    const groups = new Map<string, { view: DirectoryView; sockets: WebSocket[] }>([[OWNER_VIEW.key, { view: OWNER_VIEW, sockets: [] }]]);
    const views = new Map<string, DirectoryView>();
    const earlier: WebSocket[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      const viewer = socketViewer(socket);
      if (!viewer) { earlier.push(socket); continue; }
      const person = `${viewer.accountRole}:${viewer.principalId}`;
      const view = views.get(person) ?? this.directoryView(viewer);
      views.set(person, view);
      const group = groups.get(view.key) ?? { view, sockets: [] };
      groups.set(view.key, group);
      group.sockets.push(socket);
    }
    for (const key of [...this.sentSlices.keys()]) if (!groups.has(key)) this.sentSlices.delete(key);
    let changed = false;
    for (const [key, { view, sockets }] of groups) {
      const sent = this.sentSlices.get(key) ?? new Map<string, string>();
      this.sentSlices.set(key, sent);
      const slices = accountDirectorySlices(visibleDirectory(directory, view));
      const messages: string[] = [];
      for (const [sliceKey, slice] of slices) {
        const message = JSON.stringify(slice);
        if (sent.get(sliceKey) === message) continue;
        sent.set(sliceKey, message);
        messages.push(message);
      }
      for (const sliceKey of [...sent.keys()]) {
        if (slices.has(sliceKey)) continue;
        sent.delete(sliceKey);
        messages.push(JSON.stringify({ type: 'directory.project', projectId: sliceKey.slice('project:'.length), revision: null, workspaces: [], placements: [], operations: [] } satisfies AccountDirectoryMessage));
      }
      if (messages.length === 0) continue;
      changed = true;
      for (const socket of sockets) this.ctx.waitUntil(this.sendDirectory(socket, messages));
    }
    // A socket admitted under an earlier attachment version is closed, never sent to.
    if (changed) for (const socket of earlier) this.ctx.waitUntil(this.sendDirectory(socket, []));
    this.watches.changed();
  }

  /** Sends to one socket in order, after checking its device grant is still current; a revoked grant ends the socket. */
  private sendDirectory(socket: WebSocket, messages: readonly string[]): Promise<void> {
    const previous = this.socketDeliveries.get(socket) ?? Promise.resolve();
    const delivery = previous.then(async () => {
      try {
        if (socket.readyState !== WebSocket.OPEN) return;
        const attachment = directoryAttachment(socket);
        if (!attachment || attachment.userId !== this.env.ACCOUNT_ID) { socket.close(4401, 'RPC_DEVICE_UNKNOWN'); return; }
        // Sockets admitted before device grants were cached, or before attachments named the principal, reconnect.
        if (attachment.version !== DIRECTORY_ATTACHMENT_VERSION) { socket.close(1012, 'Directory authorization changed'); return; }
        const view = await deviceAuthority(this.env).current();
        if (!view) { socket.close(1013, DEVICE_AUTHORITY_UNAVAILABLE); return; }
        const account = accountStatus(this.env, view, attachment.userId);
        if (account.status === 'error') {
          socket.close(account.error.code === 'ACCOUNT_AUTHORITY_UNAVAILABLE' ? 1013 : 1008, account.error.code);
          return;
        }
        const device = view.device(attachment.deviceId, Date.now());
        if (!device || device.generation !== attachment.generation || device.scope.kind !== 'user' || !device.capabilities.includes('rpc.read')) {
          socket.close(4401, 'RPC_DEVICE_UNKNOWN');
          return;
        }
        // A changed account role reopens the socket under what the principal may now see; a removed person's ends it.
        const principal = view.registry?.principals?.find((record) => record.principalId === attachment.principalId);
        if (principal?.status === 'removed') { socket.close(4401, 'PRINCIPAL_REMOVED'); return; }
        if ((principal?.accountRole ?? 'owner') !== attachment.accountRole) { socket.close(1012, 'Directory authorization changed'); return; }
        for (const message of messages) socket.send(message);
      } catch {
        try { socket.close(1013, 'Directory authority unavailable'); } catch { /* Already closed. */ }
      }
    });
    this.socketDeliveries.set(socket, delivery);
    return delivery;
  }

  list(lifecycle?: 'active' | 'archived'): CloudProjectSummary[] {
    const projects = this.ctx.storage.sql.exec<ProjectIndexRow>(
      'SELECT * FROM user_projects ORDER BY name',
    ).toArray().map(projectSummary);
    if (!lifecycle) return projects;
    return projects.filter((project) => lifecycle === 'archived'
      ? project.lifecycle === 'archived'
      : project.lifecycle !== 'archived' && project.lifecycle !== 'deleting');
  }

  /** Every repository number kept (`project_repository_numbers`); `repository` is in lowercase. */
  repositoryNumbers(): { projectId: string; repository: string; number: number }[] {
    return this.ctx.storage.sql.exec<{ project_id: string; repository: string; number: number }>('SELECT project_id,repository,number FROM project_repository_numbers').toArray()
      .map((row) => ({ projectId: row.project_id, repository: row.repository, number: row.number }));
  }

  /** GitHub's number for the repository a project calls `repository`; null while GitSpace does not know it. */
  repositoryNumber(projectId: string, repository: string): number | null {
    return this.ctx.storage.sql.exec<{ number: number }>('SELECT number FROM project_repository_numbers WHERE project_id=? AND repository=?', projectId, repository.toLowerCase()).toArray()[0]?.number ?? null;
  }

  /** Keeps a repository's number. One kept already stays, unless the project's repository was set or confirmed now
   * (`set`). Answers the number kept; null for a project that is gone. */
  keepRepositoryNumber(projectId: string, repository: string, number: number, set = false): number | null {
    const { sql } = this.ctx.storage;
    if (sql.exec('SELECT 1 FROM user_projects WHERE project_id=?', projectId).toArray().length === 0) return null;
    sql.exec(`INSERT INTO project_repository_numbers(project_id,repository,number) VALUES(?,?,?) ON CONFLICT(project_id,repository) DO ${set ? 'UPDATE SET number=excluded.number' : 'NOTHING'}`, projectId, repository.toLowerCase(), number);
    return this.repositoryNumber(projectId, repository);
  }

  /** Synchronous reservation makes concurrent account repair choose the same project. */
  ensureGitSpaceProject(source: GitSpaceSourceProvenance): CloudProjectSummary {
    const projects = this.list();
    const reserved = projects.find((project) => project.role === GITSPACE_SOURCE_PROJECT_ROLE);
    if (reserved) {
      if (reserved.lifecycle !== 'cloud-only') return reserved;
      const nextSource = {
        release: reserved.source?.release ?? source.release ?? null,
        branch: reserved.source?.branch ?? source.branch ?? null,
        commit: reserved.source?.commit ?? source.commit ?? null,
      };
      if (JSON.stringify(nextSource) === JSON.stringify(reserved.source)) return reserved;
      return this.put({ ...reserved, source: nextSource, revision: reserved.revision + 1 });
    }
    const existing = projects.filter((project) => isGitSpaceSourceRepository(project.repositoryReference))
      .sort((left, right) => Number(right.lifecycle === 'active') - Number(left.lifecycle === 'active') || left.id.localeCompare(right.id))[0];
    let name = 'GitSpace';
    for (let suffix = 1; projects.some((project) => project.name === name); suffix++) name = suffix === 1 ? 'GitSpace source' : `GitSpace source ${suffix}`;
    return this.put({
      id: existing?.id ?? `gitspace-source-${crypto.randomUUID()}`,
      name: existing?.name ?? name,
      lifecycle: existing?.lifecycle === 'active' || existing?.lifecycle === 'archived' ? 'active' : 'cloud-only',
      repositoryReference: existing?.repositoryReference ?? GITSPACE_SOURCE_REPOSITORY,
      baseBranch: existing?.baseBranch ?? GITSPACE_SOURCE_BRANCH,
      role: GITSPACE_SOURCE_PROJECT_ROLE,
      source: existing ? { ...source, branch: existing.baseBranch, commit: null } : source,
      revision: (existing?.revision ?? 0) + 1,
      remote: existing?.remote ?? null,
      archivedAt: null,
      updatedAt: new Date().toISOString(),
    });
  }

  put(input: CloudProjectSummary): CloudProjectSummary {
    return this.commit(() => {
    if (this.ctx.storage.sql.exec('SELECT project_id FROM deleted_projects WHERE project_id=?', input.id).toArray().length > 0) {
      throw new Error('Deleted project identity cannot be republished');
    }
    const existing = this.list().find((project) => project.id === input.id);
    if ((existing?.role === GITSPACE_SOURCE_PROJECT_ROLE || input.role === GITSPACE_SOURCE_PROJECT_ROLE)
      && input.lifecycle !== 'active' && input.lifecycle !== 'cloud-only') throw new Error('The built-in GitSpace project cannot be archived or deleted');
    const updatedAt = new Date().toISOString();
    // An origin check does not revise the project, so of two summaries at one revision the later check wins.
    const laterRemote = 'excluded.revision>user_projects.revision OR excluded.remote_checked_at>=COALESCE(user_projects.remote_checked_at,\'\')';
    this.ctx.storage.sql.exec(
      `INSERT INTO user_projects(project_id,name,lifecycle,repository_reference,base_branch,revision,archived_at,updated_at,role,source_json,remote_head,remote_checked_at,remote_behind,remote_copy_from,remote_read_here,repositories_json,base_rewrite_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(project_id) DO UPDATE SET
         name=excluded.name,
         lifecycle=excluded.lifecycle,
         repository_reference=excluded.repository_reference,
         base_branch=excluded.base_branch,
         revision=excluded.revision,
         archived_at=excluded.archived_at,
         updated_at=excluded.updated_at,
         role=COALESCE(user_projects.role,excluded.role),
         source_json=COALESCE(excluded.source_json,user_projects.source_json),
         repositories_json=COALESCE(excluded.repositories_json,user_projects.repositories_json),
         remote_head=CASE WHEN ${laterRemote} THEN excluded.remote_head ELSE user_projects.remote_head END,
         remote_checked_at=CASE WHEN ${laterRemote} THEN excluded.remote_checked_at ELSE user_projects.remote_checked_at END,
         remote_behind=CASE WHEN ${laterRemote} THEN excluded.remote_behind ELSE user_projects.remote_behind END,
         remote_copy_from=CASE WHEN ${laterRemote} THEN excluded.remote_copy_from ELSE user_projects.remote_copy_from END,
         remote_read_here=CASE WHEN ${laterRemote} THEN excluded.remote_read_here ELSE user_projects.remote_read_here END,
         base_rewrite_json=CASE WHEN COALESCE(json_extract(excluded.base_rewrite_json,'$.version'),-1)>=COALESCE(json_extract(user_projects.base_rewrite_json,'$.version'),-1) THEN excluded.base_rewrite_json ELSE user_projects.base_rewrite_json END
       WHERE excluded.revision >= user_projects.revision`,
      input.id,
      input.name,
      input.lifecycle,
      input.repositoryReference,
      input.baseBranch,
      input.revision,
      input.archivedAt,
      updatedAt,
      input.role ?? null,
      input.source ? JSON.stringify(input.source) : null,
      input.remote?.head ?? null,
      input.remote?.checkedAt ?? null,
      input.remote ? Number(input.remote.behind) : null,
      input.remote?.copyFrom ?? null,
      input.remote ? Number(input.remote.held ?? false) : null,
      input.repositories && input.repositories.length > 1 ? JSON.stringify(input.repositories) : null,
      // A summary without it (a copy saved before it existed) keeps the one recorded.
      input.rewrite ? JSON.stringify(input.rewrite) : null,
    );
    const row = this.ctx.storage.sql.exec<ProjectIndexRow>(
      'SELECT * FROM user_projects WHERE project_id=?',
      input.id,
    ).one();
    return projectSummary(row);
    });
  }

  /** Deletes a project from the account. Its members' tabs are told it left, as when they leave it, before the
   * broadcast that follows the change. */
  remove(projectId: string): boolean {
    return this.commit(() => {
    const members = this.ctx.storage.sql.exec<{ principal_id: string }>('SELECT principal_id FROM project_members WHERE project_id=?', projectId).toArray()
      .map((row) => ({ principalId: row.principal_id, before: new Set(this.memberships(row.principal_id).keys()) }));
    const project = this.list().find((candidate) => candidate.id === projectId);
    if (project?.role === GITSPACE_SOURCE_PROJECT_ROLE) throw new Error('The built-in GitSpace project cannot be removed. Release its machine caches instead.');
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO deleted_projects(project_id) VALUES(?)', projectId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_projects WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_statuses WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_journals WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_goals WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_guides WHERE project_id=?', projectId);
    this.words.forget({ projectId });
    this.ctx.storage.sql.exec('DELETE FROM workspace_pictures WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_pulls WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM automation_summaries WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM board_triggers WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM project_members WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM hand_set_roles WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM left_handles WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM left_projects WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM project_repository_numbers WHERE project_id=?', projectId);
    this.ctx.storage.sql.exec('DELETE FROM project_site_lists WHERE project_id=?', projectId);
    const removed = this.ctx.storage.sql.exec(
      'DELETE FROM user_projects WHERE project_id=? RETURNING project_id',
      projectId,
    ).toArray().length > 0;
    for (const { principalId, before } of members) this.resendMemberships(principalId, before);
    return removed;
    });
  }

  putWorkspaceLocation(workspaceId: string, projectId: string): void {
    if (this.ctx.storage.sql.exec('SELECT project_id FROM deleted_projects WHERE project_id=?', projectId).toArray().length > 0) {
      throw new Error('Deleted project identity cannot own workspaces');
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO workspace_projects VALUES(?,?)
       ON CONFLICT(workspace_id) DO UPDATE SET project_id=excluded.project_id WHERE project_id IS NOT excluded.project_id`,
      workspaceId,
      projectId,
    );
  }

  removeWorkspaceLocation(workspaceId: string): boolean {
    this.ctx.storage.sql.exec('DELETE FROM workspace_statuses WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_journals WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_goals WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_guides WHERE workspace_id=?', workspaceId);
    this.words.forget({ workspaceId });
    this.ctx.storage.sql.exec('DELETE FROM workspace_pictures WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_pulls WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_handles WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM handle_requests WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM handle_seeds WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_stars WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_later WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_reviews WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM service_sharers WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM left_handles WHERE workspace_id=?', workspaceId);
    return this.ctx.storage.sql.exec(
      'DELETE FROM workspace_projects WHERE workspace_id=? RETURNING workspace_id',
      workspaceId,
    ).toArray().length > 0;
  }

  starredWorkspaces(principalId: string): string[] {
    return this.ctx.storage.sql.exec<{ workspace_id: string }>(
      'SELECT workspace_id FROM workspace_stars WHERE principal_id=? ORDER BY starred_at DESC',
      principalId,
    ).toArray().map(row => row.workspace_id);
  }

  /** Stars a workspace for a person, or takes the star back; one the directory does not place takes none. */
  setWorkspaceStar(principalId: string, workspaceId: string, starred: boolean): string[] {
    if (starred) {
      this.ctx.storage.sql.exec(
        'INSERT INTO workspace_stars(principal_id, workspace_id, starred_at) SELECT ?, workspace_id, ? FROM workspace_projects WHERE workspace_id=? ON CONFLICT(principal_id, workspace_id) DO UPDATE SET starred_at=excluded.starred_at',
        principalId, Date.now(), workspaceId,
      );
    } else {
      this.ctx.storage.sql.exec('DELETE FROM workspace_stars WHERE principal_id=? AND workspace_id=?', principalId, workspaceId);
    }
    return this.starredWorkspaces(principalId);
  }

  /** A workspace's project, when `viewer` sees that project; null for a workspace the directory does not place or one in
   * a project `viewer` is not in. */
  locateWorkspace(workspaceId: string, viewer: ProjectViewer): string | null {
    const row = this.ctx.storage.sql.exec<{ project_id: string }>(
      'SELECT project_id FROM workspace_projects WHERE workspace_id=?',
      workspaceId,
    ).toArray()[0];
    return row && (viewer.accountRole === 'owner' || this.memberships(viewer.principalId).has(row.project_id)) ? row.project_id : null;
  }

  getEnvironmentValues(): Record<string, string> {
    return Object.fromEntries(this.ctx.storage.sql.exec<{ name: string; value: string }>('SELECT name,value FROM environment_values').toArray().map((row) => [row.name, row.value]));
  }

  setEnvironmentValue(name: string, value: string | null): Record<string, string> {
    LifecycleMutationSchema.parse({ op: 'value', scope: 'global', name, value });
    if (value === null) this.ctx.storage.sql.exec('DELETE FROM environment_values WHERE name=?', name);
    else this.ctx.storage.sql.exec('INSERT INTO environment_values(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value', name, value);
    return this.getEnvironmentValues();
  }
}

export class ProjectAuthorityDO extends BudgetedDurableObject {
  private readonly changes: LiveChanges;
  private readonly directory: DirectoryPublisher;
  private readonly lfs: GitLfsRetention;
  private readonly siteList: ProjectSites;
  private readonly testPeopleList: ProjectTestPeople;
  protected override movePolicy(): MovePolicy {
    return { addresses: { hosted_routes: ['hostname'], hosted_pointers: ['hostname', 'pointer_json'], hosted_ingress: ['hostname'] } };
  }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const notify = (notices: LiveNotice[]) => { ctx.waitUntil(notifyBrowsers(env, notices)); };
    this.changes = new LiveChanges(ctx.storage, notify);
    this.directory = new DirectoryPublisher(ctx, env);
    this.lfs = new GitLfsRetention(ctx.storage);
    this.siteList = new ProjectSites(ctx.storage, () => { this.changes.mark('browsers'); this.changes.mark('needs-you'); this.changes.wake(); });
    this.testPeopleList = new ProjectTestPeople(ctx.storage, () => { this.changes.mark('browsers'); this.changes.wake(); });
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS environment_shared(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL)');
      // One-time: service URLs changed form, and routes from before carried no local service source.
      const routeColumns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(hosted_routes)').toArray().map(column => column.name);
      if (routeColumns.length > 0 && !routeColumns.includes('source')) this.ctx.storage.sql.exec('DROP TABLE hosted_routes');
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS project(
          project_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          repository_reference TEXT,
          base_branch TEXT NOT NULL,
          lifecycle TEXT NOT NULL,
          revision INTEGER NOT NULL,
          archived_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workspaces(
          workspace_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          name TEXT NOT NULL,
          branch TEXT NOT NULL,
          phase TEXT,
          source_kind TEXT NOT NULL,
          source_ref TEXT NOT NULL,
          lifecycle TEXT NOT NULL,
          goal_id TEXT,
          revision INTEGER NOT NULL,
          archived_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS operations(
          operation_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          workspace_id TEXT,
          kind TEXT NOT NULL,
          state TEXT NOT NULL,
          steps_json TEXT NOT NULL,
          error TEXT,
          revision INTEGER NOT NULL,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_events(
          offset INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          scope TEXT NOT NULL,
          entity TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          operation TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS canonical_sessions(
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL UNIQUE,
          omp_session_id TEXT NOT NULL,
          machine_id TEXT,
          state TEXT NOT NULL,
          session_object_key TEXT,
          session_object_hash TEXT,
          session_format_version TEXT,
          activity_json TEXT NOT NULL,
          health_json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS artifact_scopes(
          scope_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          manifest_hash TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS artifact_scope_history(
          scope_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          manifest_hash TEXT,
          committed_at TEXT NOT NULL,
          PRIMARY KEY(scope_id, generation)
        );
        CREATE TABLE IF NOT EXISTS artifact_copies(
          copy_id TEXT PRIMARY KEY,
          provenance_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS artifact_shares(
          token TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          path TEXT NOT NULL,
          expires_at TEXT,
          revoked_at TEXT,
          record_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS guide_shares(
          token TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          expires_at TEXT,
          revoked_at TEXT,
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS guide_shares_workspace ON guide_shares(workspace_id);
        CREATE TABLE IF NOT EXISTS guide_share_states(token TEXT PRIMARY KEY, state_json TEXT NOT NULL);
        -- Who made each artifact and guide link, so theirs end when they leave. Its own table: workers before it insert
        -- into the two above by position and parse a guide's record strictly. A link made before it has no row.
        CREATE TABLE IF NOT EXISTS share_makers(token TEXT PRIMARY KEY, principal_id TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS artifact_shares_path ON artifact_shares(workspace_id,path);
        CREATE INDEX IF NOT EXISTS project_events_entity ON project_events(entity,offset);
        CREATE INDEX IF NOT EXISTS operations_workspace_kind ON operations(workspace_id,kind,created_at);
        CREATE TABLE IF NOT EXISTS artifact_promotions(
          operation_id TEXT PRIMARY KEY,
          source_workspace_id TEXT NOT NULL,
          source_generation INTEGER NOT NULL,
          expected_base_generation INTEGER NOT NULL,
          committed_base_generation INTEGER,
          paths_json TEXT NOT NULL,
          state TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS hosted_routes(
          hostname TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          service_name TEXT NOT NULL,
          machine_id TEXT NOT NULL,
          ingress TEXT NOT NULL,
          port_name TEXT NOT NULL,
          port INTEGER NOT NULL,
          generation INTEGER NOT NULL,
          lease_expires_at TEXT NOT NULL,
          health TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          source TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS hosted_pointers(
          hostname TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          pointer_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS hosted_ingress(
          hostname TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_mcp_grants(
          project_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          enabled INTEGER NOT NULL,
          project_space_enabled INTEGER NOT NULL DEFAULT 1,
          workspaces_enabled INTEGER NOT NULL DEFAULT 1,
          revision INTEGER NOT NULL,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(project_id, connection_id)
        );
        CREATE TABLE IF NOT EXISTS own_mcp_grants(
          principal_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          project_space_enabled INTEGER NOT NULL,
          workspaces_enabled INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(principal_id, connection_id)
        );
      `);
      // One-time: operations no longer record target machines, a claim token or a lease.
      const operationColumns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(operations)').toArray().map(column => column.name);
      for (const column of ['target_machines_json', 'claim_token', 'lease_expires_at']) if (operationColumns.includes(column)) this.ctx.storage.sql.exec(`ALTER TABLE operations DROP COLUMN ${column}`);
      for (const column of ['input_json', 'summary', 'dismissed_at', 'restack_json', 'stays']) if (!operationColumns.includes(column)) this.ctx.storage.sql.exec(`ALTER TABLE operations ADD COLUMN ${column} TEXT`);
      // Conversation numbers belong to a space. Older authorities enforced a
      // project-wide UNIQUE column, whose SQLite autoindex cannot be dropped.
      const sessionIndexes = this.ctx.storage.sql.exec<{ name: string; unique: number }>('PRAGMA index_list(canonical_sessions)').toArray();
      const hasGlobalConversationIndex = sessionIndexes.some(index => {
        if (!index.unique) return false;
        const columns = this.ctx.storage.sql.exec<{ name: string }>(`PRAGMA index_info("${index.name.replaceAll('"', '""')}")`).toArray();
        return columns.length === 1 && columns[0]?.name === 'omp_session_id';
      });
      if (hasGlobalConversationIndex) {
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(`
            CREATE TABLE canonical_sessions_scoped(
              session_id TEXT PRIMARY KEY,
              workspace_id TEXT NOT NULL UNIQUE,
              omp_session_id TEXT NOT NULL,
              machine_id TEXT,
              state TEXT NOT NULL,
              session_object_key TEXT,
              session_object_hash TEXT,
              session_format_version TEXT,
              activity_json TEXT NOT NULL,
              health_json TEXT NOT NULL,
              revision INTEGER NOT NULL,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            INSERT INTO canonical_sessions_scoped
              SELECT session_id,workspace_id,omp_session_id,machine_id,state,session_object_key,
                session_object_hash,session_format_version,activity_json,health_json,revision,created_at,updated_at
              FROM canonical_sessions;
            DROP TABLE canonical_sessions;
            ALTER TABLE canonical_sessions_scoped RENAME TO canonical_sessions;
          `);
        });
      }
      for (const column of ['role TEXT', 'source_json TEXT', 'repositories_json TEXT', 'base_rewrite_json TEXT']) {
        try { this.ctx.storage.sql.exec(`ALTER TABLE project ADD COLUMN ${column}`); }
        catch (error) { if (!(error instanceof Error) || !/duplicate column name/u.test(error.message)) throw error; }
      }
      try { this.ctx.storage.sql.exec('ALTER TABLE workspaces ADD COLUMN source_commit TEXT'); }
      catch (error) { if (!(error instanceof Error) || !/duplicate column name/u.test(error.message)) throw error; }
      for (const column of ['repositories_json', 'opens_with', 'pinned']) {
        try { this.ctx.storage.sql.exec(`ALTER TABLE workspaces ADD COLUMN ${column} TEXT`); }
        catch (error) { if (!(error instanceof Error) || !/duplicate column name/u.test(error.message)) throw error; }
      }
      addRemoteColumns(this.ctx.storage, 'project');
      addRemoteColumns(this.ctx.storage, 'workspaces');
      try { this.ctx.storage.sql.exec('ALTER TABLE project_mcp_grants ADD COLUMN project_space_enabled INTEGER NOT NULL DEFAULT 1'); } catch {}
      try { this.ctx.storage.sql.exec('ALTER TABLE project_mcp_grants ADD COLUMN workspaces_enabled INTEGER NOT NULL DEFAULT 1'); } catch {}
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS deleted_workspaces(workspace_id TEXT PRIMARY KEY)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_relations(workspace_id TEXT PRIMARY KEY,relations_json TEXT NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS stack_comparisons(workspace_id TEXT PRIMARY KEY,source TEXT NOT NULL,result_json TEXT NOT NULL)');
      // The project's Environment (docs/ENVIRONMENT-DESIGN.md): numbered revisions and one state row. A project starts
      // with its import pending and its repository's lifecycle scripts in force.
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS environment_revisions(
          n INTEGER PRIMARY KEY,
          state TEXT NOT NULL CHECK(state IN ('saved','proposed','declined')),
          base_n INTEGER,
          snapshot_json TEXT NOT NULL,
          summary TEXT NOT NULL,
          by_principal TEXT NOT NULL,
          via TEXT,
          at INTEGER NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('lead','member','agent','import','rollback')),
          decided_by TEXT,
          decided_at INTEGER,
          decline_reason TEXT,
          import_json TEXT
        );
        CREATE TABLE IF NOT EXISTS ${ENVIRONMENT_REVISION_STATE}(
          id INTEGER PRIMARY KEY CHECK(id=1),
          import_state TEXT NOT NULL CHECK(import_state IN ('pending','proposed','done','nothing-found')),
          imported_commit TEXT,
          imported_at INTEGER,
          lifecycle_retired_at INTEGER
        );
        INSERT OR IGNORE INTO ${ENVIRONMENT_REVISION_STATE}(id,import_state) VALUES(1,'pending');
      `);
      // An import's proposal keeps what the import read and suggests (`EnvironmentImport`); objects made before hold the
      // table without it.
      try { this.ctx.storage.sql.exec('ALTER TABLE environment_revisions ADD COLUMN import_json TEXT'); } catch {}
      this.ctx.storage.sql.exec('DROP TABLE IF EXISTS lfs_origin_confirmations');
      // Issues are Chatter topics (docs/CHATTER-DESIGN.md §5.1): the QA items this log kept are dropped (exported once
      // for analysis on 2026-11-21, not backfilled).
      this.ctx.storage.sql.exec("DELETE FROM project_events WHERE entity='qa'");
      this.ctx.storage.sql.exec('DROP TABLE IF EXISTS qa_retry_reports_purged');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS origin_check(id INTEGER PRIMARY KEY CHECK(id=1),interval TEXT NOT NULL,attempted_at INTEGER)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS origin_fetch(id INTEGER PRIMARY KEY CHECK(id=1),head TEXT NOT NULL,attempts INTEGER NOT NULL,attempted_at INTEGER NOT NULL)');
      await this.armAlarm();
    });
  }

  async lfsPin(input: { publicationId: string; objects: GitLfsObject[] }): Promise<void> {
    await this.lfsProject(input.objects);
    this.lfs.retain(`publication:${input.publicationId}`, input.objects);
  }

  async lfsProtect(input: { publicationId: string; objects: GitLfsObject[] }): Promise<GitLfsObject[]> {
    await this.lfsPin(input);
    return this.lfsStored(input.objects);
  }

  /** Makes room for a machine's large files that no commit holds, in place of those it named before. */
  async lfsKeep(input: { workspaceId: string; owner: string; objects: GitLfsObject[] }): Promise<GitLfsKept> {
    await this.lfsProject(input.objects);
    const kept = this.lfs.room(input.workspaceId, input.owner, input.objects);
    this.lfs.hold(input.workspaceId, input.owner, kept);
    await this.ctx.storage.sync();
    this.removeLooseLfs();
    return { kept, stored: await this.lfsStored(kept) };
  }

  /** `uncommitted`: the objects of the workspace's current versions that no commit holds; absent from a caller that does
   * not say. */
  async lfsRetain(input: RetainedLfsSnapshot, uncommitted?: readonly GitLfsObject[]): Promise<void> {
    await this.lfsProject([...input.objects, ...uncommitted ?? []]);
    this.lfs.snapshot(input);
    if (uncommitted) this.lfs.hold(input.workspaceId, null, uncommitted);
    await this.ctx.storage.sync();
    this.removeLooseLfs();
  }

  /** Refused for a project being deleted. An object being removed is gone before it is named again. */
  private async lfsProject(objects: readonly GitLfsObject[]): Promise<void> {
    if (this.requireProject().lifecycle === 'deleting') throw new Error('LFS project is unavailable');
    if (this.lfs.removing(objects)) await this.looseLfsRemoval();
  }

  private async lfsStored(objects: readonly GitLfsObject[]): Promise<GitLfsObject[]> {
    const project = this.requireProject(), store = tenantStore(this.env);
    const present: GitLfsObject[] = [];
    for (const object of objects) {
      const stored = await store.head(gitLfsObjectKey(project.id, object.oid), `lfs:${project.id}`);
      if (stored?.sha256 === `sha256:${object.oid}` && stored.size === object.size) present.push(object);
    }
    return present;
  }

  private lfsRemoval: Promise<void> | null = null;
  /** Removes the contents of large files nothing names any more; one removal at a time. */
  looseLfsRemoval(): Promise<void> {
    this.lfsRemoval ??= (async () => {
      const { id } = this.requireProject();
      for (let oids = this.lfs.takeLoose(); oids.length > 0; oids = this.lfs.takeLoose()) {
        await this.ctx.storage.sync();
        await tenantStore(this.env).delete(oids.map(oid => gitLfsObjectKey(id, oid)));
        this.lfs.removed(oids);
      }
    })().finally(() => { this.lfsRemoval = null; });
    return this.lfsRemoval;
  }
  private removeLooseLfs(): void {
    // One that failed is taken up again by the next.
    this.ctx.waitUntil(this.looseLfsRemoval().catch((error: unknown) => console.error(JSON.stringify({ event: 'lfs_removal_failed', message: error instanceof Error ? error.message : String(error) }))));
  }

  lfsObjectAccess(oid: string): boolean {
    return this.requireProject().lifecycle !== 'deleting'
      && this.ctx.storage.sql.exec('SELECT 1 FROM lfs_references WHERE oid=? UNION SELECT 1 FROM lfs_uncommitted WHERE oid=? LIMIT 1', oid, oid).toArray().length > 0;
  }

  async lfsReleasePublication(publicationId: string): Promise<void> {
    this.lfs.release(`publication:${publicationId}`);
    await this.ctx.storage.sync();
    this.removeLooseLfs();
  }

  /** What the project's large files that no commit holds take in the cloud. */
  uncommittedLfsBytes(): number { return this.lfs.uncommittedBytes(); }

  /** This project's directory entry under a new version, so the directory takes it over the entry it holds. */
  directoryPublication(): Extract<DirectoryPublication, { source: 'project' }> | null {
    const project = this.getProject();
    return project ? this.directory.next({ source: 'project', project, workspaces: this.listWorkspaces(), operations: this.visibleOperations(), relations: this.listWorkspaceRelations() }) : null;
  }

  /** Check the origin: how often this project reads its origin on its own. */
  originCheck(): OriginCheckInterval {
    const stored = this.ctx.storage.sql.exec<{ interval: string }>('SELECT interval FROM origin_check WHERE id=1').toArray()[0]?.interval;
    return originCheckIntervalSchema.catch('daily').parse(stored);
  }

  async setOriginCheck(interval: OriginCheckInterval): Promise<OriginCheckInterval> {
    this.ctx.storage.sql.exec('INSERT INTO origin_check(id,interval) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET interval=excluded.interval', originCheckIntervalSchema.parse(interval));
    await this.armAlarm();
    return this.originCheck();
  }

  /** When this project next reads its origin on its own: its interval after the later of the last read (a push the
   * GitHub App reported counts) and the last attempt, which may have failed; now when it was never read. Null for a
   * project with no origin, or one checked only on request. */
  private nextOriginCheck(): number | null {
    const project = this.getProject();
    const interval = ORIGIN_CHECK_INTERVAL_MS[this.originCheck()];
    if (!project?.repositoryReference || project.lifecycle === 'deleting' || project.lifecycle === 'archived' || interval === null) return null;
    const attempted = this.ctx.storage.sql.exec<{ attempted_at: number | null }>('SELECT attempted_at FROM origin_check WHERE id=1').toArray()[0]?.attempted_at ?? null;
    const last = Math.max(project.remote ? Date.parse(project.remote.checkedAt) : 0, attempted ?? 0);
    return last === 0 ? Date.now() : last + interval;
  }

  private legacyEventsPending(): boolean {
    return !this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_events_purged'").toArray().length;
  }

  /** When the commits of the base branch's head on the origin are fetched next, for comparisons with it: now for a head
   * noted for the first time, later again after a failure, `ORIGIN_FETCH_ATTEMPTS` times. Null when they are here,
   * whether or not Update base moved the copy there, and for a project whose repository was never copied in. */
  private nextOriginFetch(): number | null {
    const project = this.getProject(), remote = project?.remote;
    if (!project?.repositoryReference || project.lifecycle === 'deleting' || project.lifecycle === 'archived' || !remote?.head || !remote.behind || remote.held) return null;
    // Noted by a release before this one, it says nothing of the copy yet.
    if (!remote.copyFrom && this.ctx.storage.sql.exec<{ remote_read_here: number | null }>('SELECT remote_read_here FROM project').one().remote_read_here !== null) return null;
    const last = this.ctx.storage.sql.exec<{ head: string; attempts: number; attempted_at: number }>('SELECT head,attempts,attempted_at FROM origin_fetch WHERE id=1').toArray()[0];
    if (last?.head !== remote.head) return Date.now();
    return last.attempts >= ORIGIN_FETCH_ATTEMPTS ? null : last.attempted_at + ORIGIN_FETCH_RETRY_MS;
  }

  /** A comparison found that the base branch's head on the origin isn't here: it is fetched if that is still due, for a
   * project whose head was noted before heads were fetched. */
  async wantOriginHead(): Promise<void> {
    if (this.nextOriginFetch() !== null) await this.armAlarm();
  }

  /** The alarm wakes at once for a background operation, else for the earliest of the legacy purge's next batch, the
   * next origin check and the next fetch of the origin's head, or not at all. */
  private async armAlarm(purgeAt: number | null = null): Promise<void> {
    if (this.nextQueuedOperation()) { await this.ctx.storage.setAlarm(Date.now()); return; }
    const due = Math.min(purgeAt ?? (this.legacyEventsPending() ? Date.now() + 1_000 : Infinity), this.nextOriginCheck() ?? Infinity, this.nextOriginFetch() ?? Infinity);
    if (due === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, due));
  }

  /** True while this instance's alarm runs background operations. */
  private drainingOperations = false;
  /** Wakes an active alarm drain loop when a new operation arrives while slots are free. */
  private wakeDrain: (() => void) | null = null;

  async alarm(): Promise<void> {
    // Background operations run up to `MAX_CONCURRENT_WORKSPACE_OPERATIONS` concurrently for distinct workspaces,
    // while project-wide operations (`workspaceId === null`) act as strict FIFO barriers and same-workspace /
    // stack-related operations stay serialized (verified in specs/project-operation-pool.qnt).
    // One cut off by a release or reset is still `running` and runs again from its first step (every step is safe to
    // repeat). An alarm runs at most 15 minutes, so a run stops starting operations after `OPERATION_SLICE_MS` and
    // leaves the rest to the next.
    if (!this.drainingOperations) {
      this.drainingOperations = true;
      const inFlight = new Map<string, { operation: CloudProjectOperation; done: Promise<void> }>();
      try {
        const sliceStarted = Date.now();
        const attempted = new Set<string>();
        while (Date.now() - sliceStarted < OPERATION_SLICE_MS) {
          const activeOps = new Map<string, CloudProjectOperation>([...inFlight].map(([id, entry]) => [id, entry.operation]));
          const runnable = selectRunnableOperations(
            this.pendingOperations(),
            activeOps,
            attempted,
            this.workspaceParentMap(),
            MAX_CONCURRENT_WORKSPACE_OPERATIONS,
          );
          for (const next of runnable) {
            attempted.add(next.id);
            const done = runQueuedOperation(this.env, next, this.operationRequest(next.id))
              .finally(() => { inFlight.delete(next.id); });
            inFlight.set(next.id, { operation: next, done });
          }
          if (inFlight.size === 0) break;
          const wake = Promise.withResolvers<void>();
          this.wakeDrain = () => wake.resolve();
          try {
            const races: Promise<void>[] = [...inFlight.values()].map(entry => entry.done);
            const projectRunning = [...inFlight.values()].some(entry => entry.operation.workspaceId === null);
            if (!projectRunning && inFlight.size < MAX_CONCURRENT_WORKSPACE_OPERATIONS) races.push(wake.promise);
            await Promise.race(races);
          } finally {
            this.wakeDrain = null;
          }
        }
        if (inFlight.size > 0) await Promise.all([...inFlight.values()].map(entry => entry.done));
      } finally {
        this.wakeDrain = null;
        this.drainingOperations = false;
      }
    }
    let purgeAt: number | null = null;
    // Legacy machines mirrored every local fact (streamed transcript updates, agent activity, generations) into this
    // log; the cloud runtime reads none of it. Delete it in batches of 1,000 every 10 seconds: each event is about two
    // written rows (with its index), so the purge stays near 720k rows an hour, under the storage breaker (2M per 10
    // minutes) and the watchdog's alert (1M an hour). At 20,000 a second it wrote 14.2M rows in an hour on 2026-10-15.
    if (this.legacyEventsPending()) {
      const deleted = this.ctx.storage.sql.exec(`DELETE FROM project_events WHERE offset IN (SELECT offset FROM project_events WHERE entity NOT IN (${CURRENT_EVENT_ENTITIES.map(() => '?').join(',')}) LIMIT 1000)`, ...CURRENT_EVENT_ENTITIES).rowsWritten;
      if (deleted === 0) this.ctx.storage.sql.exec('CREATE TABLE legacy_events_purged(done INTEGER)');
      else purgeAt = Date.now() + 10_000;
    }
    const next = this.nextOriginCheck();
    if (next !== null && next <= Date.now()) {
      const project = this.requireProject();
      this.ctx.storage.sql.exec("INSERT INTO origin_check(id,interval,attempted_at) VALUES(1,'daily',?) ON CONFLICT(id) DO UPDATE SET attempted_at=excluded.attempted_at", Date.now());
      try {
        const heads = await readOriginHeads(this.env, project, this.listWorkspaces());
        if (heads.length > 0) await this.recordRemoteHeads(heads, 'cloud');
      } catch (error) {
        // Tried again at the next interval; the project keeps its last known origin state. An origin only a machine reads
        // is not a failure: the cloud cannot call a machine, so only Check origin on the project page reads it.
        if (error instanceof OriginNeedsMachineError) console.log(JSON.stringify({ event: 'origin_check_skipped', projectId: project.id, reason: error.message }));
        else console.warn(JSON.stringify({ event: 'origin_check_failed', projectId: project.id, message: error instanceof Error ? error.message : String(error) }));
      }
    }
    const fetchAt = this.nextOriginFetch();
    if (fetchAt !== null && fetchAt <= Date.now()) {
      const project = this.requireProject(), wanted = project.remote?.head ?? null;
      this.ctx.storage.sql.exec('INSERT INTO origin_fetch(id,head,attempts,attempted_at) VALUES(1,?,1,?) ON CONFLICT(id) DO UPDATE SET attempts=CASE WHEN head=excluded.head THEN attempts+1 ELSE 1 END,head=excluded.head,attempted_at=excluded.attempted_at', wanted, Date.now());
      try { await this.recordRemoteHeads([{ branch: project.baseBranch, head: await holdOriginHead(this.env, project) }], 'cloud'); }
      catch (error) {
        // A comparison with the base goes on saying that its copy is old.
        console.warn(JSON.stringify({ event: 'origin_head_not_held', projectId: project.id, head: wanted, message: error instanceof Error ? error.message : String(error) }));
      }
    }
    await this.armAlarm(purgeAt);
  }

  private committing = false;
  private commit<T>(entity: string, entityId: string | null, mutate: () => T): T {
    if (this.committing) return mutate();
    const result = this.ctx.storage.transactionSync(() => {
      this.committing = true;
      try {
        const value = mutate();
        this.changes.mark(`project:${this.requireProject().id}`);
        return value;
      } finally { this.committing = false; }
    });
    // Project, workspace (relations included) and operation records are in the directory.
    if (entity === 'project' || entity === 'workspace' || entity === 'operation') this.directory.publish({ source: 'project', project: this.requireProject(), workspaces: this.listWorkspaces(), operations: this.visibleOperations(), relations: this.listWorkspaceRelations() });
    this.changes.wake();
    return result;
  }

  /** `repositories`: a project of several repositories, its whole list (`ProjectRepository`), the first being
   * `repositoryReference` at `baseBranch`; recorded once, here. */
  async bootstrap(input: {
    id: string;
    name: string;
    repositoryReference: string | null;
    baseBranch: string;
    repositories?: readonly ProjectRepository[];
    createdBy: string;
  }): Promise<CloudProjectSummary> {
    const project = this.bootstrapProject(input);
    await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).ensureProjectInference(project.id);
    const current = this.requireProject();
    if (current.lifecycle === 'archived' || current.lifecycle === 'deleting') throw new Error(`Cannot bootstrap ${current.lifecycle} project`);
    return current;
  }

  private bootstrapProject(input: {
    id: string;
    name: string;
    repositoryReference: string | null;
    baseBranch: string;
    repositories?: readonly ProjectRepository[];
    createdBy: string;
  }): CloudProjectSummary {
    return this.commit('project', input.id, () => {
    const current = this.getProject();
    if (current && current.id !== input.id) throw new Error('Project identity mismatch');
    if (current?.lifecycle === 'archived' || current?.lifecycle === 'deleting') {
      throw new Error(`Cannot bootstrap ${current.lifecycle} project`);
    }
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO project(project_id,name,repository_reference,base_branch,lifecycle,revision,archived_at,created_at,updated_at,repositories_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
      input.id,
      input.name,
      input.repositoryReference,
      input.baseBranch,
      'provisioning',
      1,
      null,
      now,
      now,
      input.repositories && input.repositories.length > 1 ? JSON.stringify(input.repositories) : null,
    );
    return this.requireProject();
    });
  }

  async ensureGitSpaceProject(input: CloudProjectSummary): Promise<CloudProjectSummary> {
    const project = this.commit('project', input.id, () => {
    if (input.role !== GITSPACE_SOURCE_PROJECT_ROLE) throw new Error('Invalid built-in GitSpace project identity');
    const current = this.getProject();
    if (current && current.id !== input.id) throw new Error('Project identity mismatch');
    if (current?.lifecycle === 'deleting') throw new Error('Deleted project identity cannot be restored');
    if (!current) {
      this.bootstrapProject({ ...input, createdBy: 'account' });
    } else if (current.role === GITSPACE_SOURCE_PROJECT_ROLE && current.revision >= input.revision) {
      return current;
    }
    // The origin state recorded for an old base branch says nothing about a new one.
    if (current && current.baseBranch !== input.baseBranch) this.ctx.storage.sql.exec('UPDATE project SET remote_head=NULL,remote_checked_at=NULL,remote_behind=NULL');
    this.ctx.storage.sql.exec(
      'UPDATE project SET role=?,source_json=?,base_branch=?,lifecycle=?,revision=?,archived_at=NULL,updated_at=?',
      GITSPACE_SOURCE_PROJECT_ROLE, JSON.stringify(input.source), input.baseBranch,
      current?.lifecycle === 'active' ? 'active' : input.lifecycle,
      Math.max(current?.revision ?? 0, input.revision), new Date().toISOString(),
    );
    return this.requireProject();
    });
    await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).ensureProjectInference(project.id);
    // The built-in project is usable from the first sidebar render: its base workspace exists before anyone opens it.
    this.ensureBaseWorkspace({ userId: this.env.ACCOUNT_ID, projectId: project.id });
    return this.requireProject();
  }

  setBaseBranch(expectedRevision: number, baseBranch: string, sourceCommit: string): CloudProjectSummary {
    return this.commit('project', null, () => {
      const current = this.requireProject();
      if (current.lifecycle !== 'active' && current.lifecycle !== 'cloud-only') throw new Error(`Project must be active to change its base branch; it is ${current.lifecycle}`);
      if (current.revision !== expectedRevision) throw new Error(`Project revision conflict: expected ${expectedRevision}, actual ${current.revision}`);
      if (!baseBranch || baseBranch.startsWith('-') || /[\u0000-\u001f\u007f]/u.test(baseBranch)) throw new Error('Invalid base branch');
      if (!/^[0-9a-f]{40}$/u.test(sourceCommit)) throw new Error('Invalid base branch commit');
      const now = new Date().toISOString();
      // The origin state recorded for the old base branch says nothing about the new one.
      if (current.baseBranch !== baseBranch) {
        this.ctx.storage.sql.exec('UPDATE project SET remote_head=NULL,remote_checked_at=NULL,remote_behind=NULL');
        this.ctx.storage.sql.exec("UPDATE workspaces SET remote_head=NULL,remote_checked_at=NULL,remote_behind=NULL WHERE workspace_id=? AND kind='base'", current.id);
      }
      this.ctx.storage.sql.exec("UPDATE workspaces SET branch=?,source_ref=CASE WHEN source_kind='base' THEN ? ELSE source_ref END,source_commit=?,revision=revision+1,updated_at=? WHERE workspace_id=? AND kind='base'", baseBranch, baseBranch, sourceCommit, now, current.id);
      this.ctx.storage.sql.exec('UPDATE project SET base_branch=?,revision=revision+1,updated_at=?', baseBranch, now);
      // What was found and done about the old base branch's rewrites drops with it.
      if (current.baseBranch !== baseBranch && current.rewrite) this.writeBaseRewrite({});
      return this.requireProject();
    });
  }

  /** The project's origin moves to another address: a fork, or a repository that moved. Workspaces keep their branches;
   * what was read from the old origin says nothing about the new one, so every branch is unchecked until read again. */
  setRepository(expectedRevision: number, repositoryReference: string): CloudProjectSummary {
    return this.commit('project', null, () => {
      const current = this.requireProject();
      if (current.lifecycle !== 'active') throw new Error(`Project must be active to change its repository; it is ${current.lifecycle}`);
      if (current.revision !== expectedRevision) throw new Error(`Project revision conflict: expected ${expectedRevision}, actual ${current.revision}`);
      const reference = normalizeRemoteRepositoryUrl(repositoryReference);
      if (reference === current.repositoryReference) return current;
      this.ctx.storage.sql.exec('UPDATE project SET remote_head=NULL,remote_checked_at=NULL,remote_behind=NULL');
      this.ctx.storage.sql.exec('UPDATE workspaces SET remote_head=NULL,remote_checked_at=NULL,remote_behind=NULL');
      this.ctx.storage.sql.exec('UPDATE project SET repository_reference=?,revision=revision+1,updated_at=?', reference, new Date().toISOString());
      // A divergence or confirmed reset read from the old origin says nothing about the new one.
      if (current.rewrite?.diverged || current.rewrite?.grant) this.writeBaseRewrite({ diverged: null, grant: null });
      return this.requireProject();
    });
  }

  /** Origin updates run one at a time, in arrival order: each reads histories between its read and its commit. */
  private remoteUpdates: Promise<unknown> = Promise.resolve();

  /**
   * The origin's heads of some branches, as a push webhook or a check of the origin read them (`head` null: the branch
   * is absent there). The project takes its base branch's head and every workspace on a listed branch takes its own,
   * each checked now and marked behind when GitSpace's copy lacks it. Committed with a project notice and mirrored into
   * the account's project list. `readBy`: the cloud, at the origin itself or from GitHub's push, or a computer, whose
   * word says that the copy is behind but never what a workspace is compared with (`remote.held`).
   */
  recordRemoteHeads(heads: Array<{ branch: string; head: string | null }>, readBy: 'cloud' | 'computer' = 'computer'): Promise<CloudProjectSummary> {
    const reported = new Map(RemoteHeadsSchema.parse(heads).map(({ branch, head }) => [branch, head]));
    const checkedAt = new Date().toISOString();
    const update = this.remoteUpdates.then(async () => {
      const project = this.requireProject();
      if (project.lifecycle === 'deleting') return project;
      const targets = [
        { workspace: null, branch: project.baseBranch },
        ...this.listWorkspaces().filter((workspace) => workspace.lifecycle !== 'deleting').map((workspace) => ({ workspace, branch: workspace.branch })),
      ].flatMap((target) => {
        const head = reported.get(target.branch);
        return head === undefined ? [] : [{ ...target, head }];
      });
      if (targets.length === 0) return project;
      const states = await Promise.all(targets.map(async ({ workspace, branch, head }) => ({
        workspace, branch, head, behind: head !== null && await behindOrigin(this.env, this.env.ACCOUNT_ID, project.id, branch, workspace, head),
      })));
      // Both say how a comparison with the base stands while its copy is behind; the origin's state is recorded without
      // them too.
      const base = states.find(({ workspace, behind }) => workspace === null && behind);
      const copyFrom = base ? await projectCopyFrom(this.env, project.id, project.baseBranch).catch(() => null) : null;
      const held = readBy === 'cloud' && base?.head ? await new ArtifactsCodeStore(this.env.ARTIFACTS).readCommit(artifactsProjectRepository(project.id), base.head).then(commit => commit !== null, () => false) : false;
      const updated = this.commit('project', null, () => {
        // A branch renamed while histories were read keeps its state cleared.
        for (const { workspace, branch, head, behind } of states) {
          if (workspace === null) this.ctx.storage.sql.exec('UPDATE project SET remote_head=?,remote_checked_at=?,remote_behind=?,remote_copy_from=?,remote_read_here=? WHERE base_branch=?', head, checkedAt, Number(behind), copyFrom, Number(held), branch);
          else this.ctx.storage.sql.exec('UPDATE workspaces SET remote_head=?,remote_checked_at=?,remote_behind=? WHERE workspace_id=? AND branch=?', head, checkedAt, Number(behind), workspace.id, branch);
          // The copy holds origin's head again: what diverged before is over.
          if (workspace === null && head !== null && !behind && this.requireProject().rewrite?.diverged) this.writeBaseRewrite({ diverged: null });
        }
        return this.requireProject();
      });
      await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).put(updated);
      // Where the base branch's head isn't here yet, its commits are fetched next (`nextOriginFetch`).
      await this.armAlarm();
      return updated;
    });
    // A failed update fails its caller only; the next one still runs.
    this.remoteUpdates = update.catch(() => undefined);
    return update;
  }

  /** `patch` applied to the project's base branch against an origin that rewrites it, inside a commit. A divergence,
   * reset or grant of a branch other than the base branch is dropped: it says nothing about the branch in use. The
   * version advances, so the account's project list keeps the newest. */
  private writeBaseRewrite(patch: BaseRewritePatch): CloudProjectSummary {
    const project = this.requireProject();
    const current = project.rewrite ?? NO_BASE_REWRITE;
    const next = baseRewriteSchema.parse({ ...current, ...BaseRewritePatchSchema.parse(patch), version: current.version + 1 });
    const ofBase = <T extends { branch: string }>(entry: T | null): T | null => entry?.branch === project.baseBranch ? entry : null;
    const stored: BaseRewrite = { ...next, diverged: ofBase(next.diverged), lastReset: ofBase(next.lastReset), grant: ofBase(next.grant) };
    this.ctx.storage.sql.exec('UPDATE project SET base_rewrite_json=?', JSON.stringify(stored));
    return this.requireProject();
  }

  /** Records a change to the base branch against an origin that rewrites it (`BaseRewrite`): the follow setting, a
   * divergence found, a reset made, or a confirmed reset a machine copy may make. Mirrored into the account's project
   * list. */
  async updateBaseRewrite(patch: BaseRewritePatch): Promise<CloudProjectSummary> {
    const updated = this.commit('project', null, () => this.writeBaseRewrite(patch));
    await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).put(updated);
    return updated;
  }

  getProject(): CloudProjectSummary | null {
    const row = this.ctx.storage.sql.exec<ProjectIndexRow>(
      'SELECT * FROM project LIMIT 1',
    ).toArray()[0];
    return row ? projectSummary(row) : null;
  }


  /** Values and approvals every workspace of this project shares. */
  environmentShared(): SharedEnvironment {
    this.requireProject();
    const row = this.ctx.storage.sql.exec<{ data: string }>('SELECT data FROM environment_shared WHERE id=1').toArray()[0];
    return row ? z.object({ values: z.record(z.string(), z.string()), approvals: LifecycleStateSchema.shape.approvals }).parse(JSON.parse(row.data)) : { values: {}, approvals: [] };
  }

  /** Applies the change one workspace's environment transition made to the shared part. */
  applyEnvironmentShared(change: SharedEnvironmentChange): SharedEnvironment {
    const shared = this.environmentShared();
    for (const [name, value] of Object.entries(change.values)) {
      if (value === null) delete shared.values[name]; else shared.values[name] = value;
    }
    const replaced = new Set([...change.revoked, ...change.approvals.map(approval => approval.executionHash)]);
    shared.approvals = [...shared.approvals.filter(approval => !replaced.has(approval.executionHash)), ...change.approvals];
    this.ctx.storage.sql.exec('INSERT INTO environment_shared(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data', JSON.stringify(shared));
    return shared;
  }

  getEnvironmentValues(): Record<string, string> {
    return this.environmentShared().values;
  }

  setEnvironmentValue(name: string, value: string | null): Record<string, string> {
    LifecycleMutationSchema.parse({ op: 'value', scope: 'project', name, value });
    return this.applyEnvironmentShared({ values: { [name]: value }, approvals: [], revoked: [] }).values;
  }

  /** The project's test people and its pretend sign-ins (`project-test-people.ts`). */
  testPeople(): StoredTestPeople { return this.testPeopleList.get(); }
  changeTestPeople(change: TestPeopleChange, by: string): StoredTestPeople {
    this.requireProject();
    this.testPeopleList.change(change, by);
    return this.testPeopleList.get();
  }

  /** The sites this project's agents may open in a Chrome (`project-sites.ts`), and whether it has taken over what its
   * Environment declared. */
  sites(): { sites: StoredSite[]; adopted: boolean } {
    return { sites: this.siteList.list(), adopted: this.siteList.adopted() };
  }
  async adoptSites(declared: LifecycleState['browserOrigins']): Promise<StoredSite[]> {
    const first = !this.siteList.adopted(), before = this.siteList.list().length;
    const sites = this.siteList.adopt(declared, this.environmentShared().approvals);
    if (first || sites.length !== before) await this.listSites();
    return sites;
  }
  async putSite(site: Parameters<ProjectSites['put']>[0]): Promise<SiteAsk[]> {
    this.requireProject();
    const asks = this.siteList.put(site);
    await this.listSites();
    return asks;
  }
  async decideSite(pattern: string, allow: boolean, by: string): Promise<SiteDecision | null> {
    const decided = this.siteList.decide(pattern, allow, by);
    await this.listSites();
    return decided;
  }
  async removeSite(pattern: string, by: string): Promise<SiteAsk[]> {
    const asks = this.siteList.remove(pattern, by);
    await this.listSites();
    return asks;
  }
  /** The account's index keeps every project's list, for what reads them all: a person's own sites and Needs you. */
  private async listSites(): Promise<void> {
    const { id } = this.requireProject();
    await acrossRelease(() => accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).putSiteList(id, this.siteList.list()));
  }

  /** One-time move of a workspace's environment into its workspace object: the rows this project still holds. */
  exportEnvironment(spaceId: string): ExportedEnvironment {
    if (!this.legacyEnvironment()) return { state: null, runs: [] };
    return {
      state: this.ctx.storage.sql.exec<{ data: string }>('SELECT data FROM environment_state WHERE space_id=?', spaceId).toArray()[0]?.data ?? null,
      runs: this.ctx.storage.sql.exec<{ id: string; scope: string; data: string }>('SELECT id,scope,data FROM lifecycle_runs WHERE space_id=? ORDER BY rowid', spaceId).toArray(),
    };
  }

  exportEnvironmentLogs(spaceId: string, after: ExportedLogs['next']): ExportedLogs {
    if (!this.legacyEnvironment()) return { rows: [], next: null };
    const limit = 64;
    const rows = this.ctx.storage.sql.exec<{ runId: string; offset: number; output: string }>(
      'SELECT l.run_id AS runId,l.offset AS offset,l.output AS output FROM lifecycle_logs l JOIN lifecycle_runs r ON r.id=l.run_id WHERE r.space_id=? AND (l.run_id,l.offset)>(?,?) ORDER BY l.run_id,l.offset LIMIT ?',
      spaceId, after?.runId ?? '', after?.offset ?? -1, limit + 1,
    ).toArray();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { rows: page, next: rows.length > limit && last ? { runId: last.runId, offset: last.offset } : null };
  }

  /** After the workspace object imported them; the tables go once no workspace is left in them. */
  forgetEnvironment(spaceId: string): void {
    if (!this.legacyEnvironment()) return;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM lifecycle_logs WHERE run_id IN (SELECT id FROM lifecycle_runs WHERE space_id=?)', spaceId);
      this.ctx.storage.sql.exec('DELETE FROM lifecycle_runs WHERE space_id=?', spaceId);
      this.ctx.storage.sql.exec('DELETE FROM environment_state WHERE space_id=?', spaceId);
      if (!this.ctx.storage.sql.exec('SELECT 1 FROM environment_state LIMIT 1').toArray().length && !this.ctx.storage.sql.exec('SELECT 1 FROM lifecycle_runs LIMIT 1').toArray().length) {
        this.ctx.storage.sql.exec('DROP TABLE IF EXISTS lifecycle_logs; DROP TABLE IF EXISTS lifecycle_runs; DROP TABLE IF EXISTS environment_state');
      }
    });
  }

  private legacyEnvironment(): boolean {
    return this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='lifecycle_runs'").toArray().length > 0;
  }

  async setProjectLifecycle(expectedRevision: number, lifecycle: ProjectLifecycle): Promise<CloudProjectSummary> {
    if (lifecycle === 'deleting') return this.deleteProject(expectedRevision);
    return this.commit('project', null, () => {
    const current = this.requireProject();
    if (current.lifecycle === 'deleting') throw new Error('Deleted project identity cannot be restored');
    if (current.role === GITSPACE_SOURCE_PROJECT_ROLE && lifecycle !== 'active' && lifecycle !== 'cloud-only') {
      throw new Error('The built-in GitSpace project cannot be archived or deleted. Release its machine caches instead.');
    }
    if (current.revision !== expectedRevision) {
      throw new Error(`Project revision conflict: expected ${expectedRevision}, actual ${current.revision}`);
    }
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      'UPDATE project SET lifecycle=?,revision=revision+1,archived_at=?,updated_at=?',
      lifecycle,
      lifecycle === 'archived' ? now : null,
      now,
    );
    return this.requireProject();
    });
  }

  listWorkspaces(): CloudWorkspaceDefinition[] {
    return this.ctx.storage.sql.exec<WorkspaceRow>(
      'SELECT * FROM workspaces ORDER BY kind,name',
    ).toArray().map(workspaceDefinition);
  }

  /** One workspace definition by primary key; use instead of `listWorkspaces().find(...)`. */
  getWorkspace(workspaceId: string): CloudWorkspaceDefinition | null {
    const row = this.ctx.storage.sql.exec<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id=?', workspaceId).toArray()[0];
    return row ? workspaceDefinition(row) : null;
  }

  /** Each stacked workspace's last history comparison, or why its commits could not be compared, as JSON, with the
   * commits and branches it read (`source`): reused while they are unchanged, and the earlier reading the next comparison starts from. */
  stackComparisons(): Record<string, { source: string; resultJson: string }> {
    return Object.fromEntries(this.ctx.storage.sql.exec<{ workspace_id: string; source: string; result_json: string }>('SELECT workspace_id,source,result_json FROM stack_comparisons').toArray()
      .map(row => [row.workspace_id, { source: row.source, resultJson: row.result_json }]));
  }

  putStackComparison(workspaceId: string, source: string, resultJson: string): void {
    this.ctx.storage.sql.exec('INSERT INTO stack_comparisons(workspace_id,source,result_json) VALUES(?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET source=excluded.source,result_json=excluded.result_json', workspaceId, source, resultJson);
  }

  /** The canonical relation graph of this project's workspaces, keyed by workspace id. Rows stored when stacking also
   * added a waits-on read back without it. */
  listWorkspaceRelations(): Record<string, WorkspaceRelations> {
    return Object.fromEntries(this.ctx.storage.sql.exec<{ workspace_id: string; relations_json: string }>('SELECT workspace_id,relations_json FROM workspace_relations').toArray()
      .map(row => [row.workspace_id, normalizeRelations(row.workspace_id, WorkspaceRelationsSchema.parse(JSON.parse(row.relations_json)))]));
  }

  /** Replaces a workspace's relations after validating them against the project's workspaces (no unknown targets, no
   * stack loop or waits-on cycle, the workspace no further along than a new stack parent). `expected`, when given, is
   * what the writer last read: relations that changed since are refused. A domain refusal is returned, not thrown, so
   * its typed failure survives the Durable Object boundary. */
  setWorkspaceRelations(workspaceId: string, input: WorkspaceRelationsInput, expected?: WorkspaceRelationsInput): { status: 'ok'; value: WorkspaceRelations } | { status: 'error'; failure: WorkspaceFailure } {
    try {
      const value = this.commit('workspace', workspaceId, () => {
        const project = this.requireProject();
        if (project.lifecycle === 'archived' || project.lifecycle === 'deleting') throw new Error(`Cannot change workspace relations of a ${project.lifecycle} project`);
        const workspaces = this.listWorkspaces().filter(workspace => workspace.kind === 'worktree' && workspace.lifecycle !== 'deleting');
        const existing = this.listWorkspaceRelations();
        if (expected) {
          const current = existing[workspaceId] ?? emptyRelations();
          const wanted = normalizeRelations(workspaceId, expected);
          if (JSON.stringify([current.stackedOn, [...current.dependsOn].sort(), [...current.relatedTo].sort()]) !== JSON.stringify([wanted.stackedOn, [...wanted.dependsOn].sort(), [...wanted.relatedTo].sort()])) {
            const name = workspaces.find(workspace => workspace.id === workspaceId)?.name ?? workspaceId;
            throw new WorkspaceDomainError({ domain: 'workspace', code: 'WORKSPACE_REVISION_INVALID', message: `${name}'s relations changed since; nothing was changed`, context: { workspaceId } });
          }
        }
        const carriers = workspaces.map(workspace => ({ id: workspace.id, name: workspace.name, phase: workspace.phase ?? 'plan' }));
        const relations = resolveWorkspaceRelations(workspaceId, input, carriers, new Map(Object.entries(existing)));
        this.putRelations(workspaceId, relations);
        return relations;
      });
      return { status: 'ok', value };
    } catch (error) {
      if (error instanceof WorkspaceDomainError) return { status: 'error', failure: error.toJSON() };
      throw error;
    }
  }

  private putRelations(workspaceId: string, relations: WorkspaceRelations): void {
    this.ctx.storage.sql.exec('INSERT INTO workspace_relations(workspace_id,relations_json) VALUES(?,?) ON CONFLICT(workspace_id) DO UPDATE SET relations_json=excluded.relations_json', workspaceId, JSON.stringify(relations));
  }

  private recordRestack(operationId: string, restack: StackRestack): void {
    this.ctx.storage.sql.exec('UPDATE operations SET restack_json=?,revision=revision+1,updated_at=? WHERE operation_id=?', JSON.stringify(restack), new Date().toISOString(), operationId);
  }

  /** The project's worktree workspaces as a stack reorganization reads them, stacked as `relations` say. */
  private restackItems(relations: Record<string, WorkspaceRelations>): RestackItem[] {
    return this.listWorkspaces().filter(workspace => workspace.kind === 'worktree').map(workspace => ({
      id: workspace.id, name: workspace.name, phase: workspace.phase ?? null, stackedOn: relations[workspace.id]?.stackedOn ?? null,
      open: workspace.lifecycle !== 'archived' && workspace.lifecycle !== 'deleting',
    }));
  }

  /** Inside the write that records `workspaceId` archived: moves the open workspaces stacked on it (`archiveRestack`:
   * a head's furthest member promoted, the others onto it; a member's onto its parent) and records the moves on its
   * queued or running archive operation. Their other relations stay. */
  private restackArchived(workspaceId: string): void {
    const relations = this.listWorkspaceRelations();
    const moved = archiveRestack(this.restackItems(relations), workspaceId);
    for (const move of moved) this.putRelations(move.workspaceId, normalizeRelations(move.workspaceId, { ...relations[move.workspaceId] ?? emptyRelations(), stackedOn: move.to }));
    const operation = this.ctx.storage.sql.exec<{ operation_id: string }>("SELECT operation_id FROM operations WHERE workspace_id=? AND kind='workspace.archive' AND state IN ('queued','running') ORDER BY created_at DESC LIMIT 1", workspaceId).toArray()[0];
    if (operation) this.recordRestack(operation.operation_id, { moved, kept: [] });
  }

  /** Puts back, newest first, each of `moves` whose workspace is still stacked where it put it (compare-and-set),
   * through the same checks as any relation write. A workspace moved, archived or deleted since, or one the phase rule
   * or a stack loop refuses, stays, kept with why. Runs inside the caller's write. */
  private putBack(moves: readonly StackMove[]): StackRestack {
    const workspaces = this.listWorkspaces().filter(workspace => workspace.kind === 'worktree' && workspace.lifecycle !== 'deleting');
    const carriers = workspaces.map(workspace => ({ id: workspace.id, name: workspace.name, phase: workspace.phase ?? 'plan' }));
    const existing = new Map(Object.entries(this.listWorkspaceRelations()));
    const restack: StackRestack = { moved: [], kept: [] };
    for (const move of moves.toReversed()) {
      const workspace = workspaces.find(candidate => candidate.id === move.workspaceId);
      const current = existing.get(move.workspaceId) ?? emptyRelations();
      const name = workspace?.name ?? move.workspaceId;
      const changed = !workspace ? `${name} was deleted` : workspace.lifecycle === 'archived' ? `${name} is archived` : current.stackedOn !== move.to ? `${name} was moved since` : null;
      if (changed) { restack.kept.push({ ...move, reason: changed }); continue; }
      try {
        const relations = resolveWorkspaceRelations(move.workspaceId, { ...current, stackedOn: move.from }, carriers, existing);
        this.putRelations(move.workspaceId, relations);
        existing.set(move.workspaceId, relations);
        restack.moved.push({ workspaceId: move.workspaceId, from: move.to, to: move.from });
      } catch (error) {
        if (!(error instanceof WorkspaceDomainError)) throw error;
        restack.kept.push({ ...move, reason: error.message });
      }
    }
    return restack;
  }

  /** An archive's Undo, run by the restore operation `operationId` once the workspace is back: puts back, in one write,
   * the moves the archive operation `archiveOperationId` recorded (`putBack`). Records the result on the restore
   * operation; run again, it returns what it recorded. */
  undoArchiveRestack(operationId: string, archiveOperationId: string): StackRestack {
    return this.commit('operation', operationId, () => {
      const recorded = this.getOperation(operationId).restack;
      if (recorded) return recorded;
      const restack = this.putBack(this.getOperation(archiveOperationId).restack?.moved ?? []);
      this.recordRestack(operationId, restack);
      return restack;
    });
  }

  /**
   * The head `workspaceId` hands its stack to `newHeadId` (`leaveStack`), or, with null, disbands it (`disbandStack`),
   * in one write through the checks of every relation write (`resolveWorkspaceRelations`). A new head that a moved
   * member is further along than is refused naming them. `expected`, when given, is the moves the writer computed from
   * what it last read: a stack that changed since is refused. A domain refusal is returned, not thrown, so its typed
   * failure survives the Durable Object boundary.
   */
  changeStack(workspaceId: string, newHeadId: string | null, expected?: readonly StackMove[]): { status: 'ok'; value: StackRestack } | { status: 'error'; failure: WorkspaceFailure } {
    try {
      const value = this.commit('workspace', workspaceId, () => {
        const project = this.requireProject();
        if (project.lifecycle === 'archived' || project.lifecycle === 'deleting') throw new Error(`Cannot change workspace relations of a ${project.lifecycle} project`);
        const relations = this.listWorkspaceRelations();
        const items = this.restackItems(relations);
        const head = items.find(item => item.id === workspaceId);
        const members = openStackMembers(items, workspaceId);
        if (!head?.open || items.some(item => item.open && item.id === head.stackedOn) || !members.length) {
          throw new WorkspaceDomainError({ domain: 'workspace', code: 'WORKSPACE_RELATIONS_INVALID', message: `${head?.name ?? workspaceId} heads no stack`, context: { workspaceId } });
        }
        const next = newHeadId === null ? null : members.find(member => member.id === newHeadId);
        if (next === undefined) throw new WorkspaceDomainError({ domain: 'workspace', code: 'WORKSPACE_RELATIONS_INVALID', message: `${items.find(item => item.id === newHeadId)?.name ?? newHeadId} isn't in ${head.name}'s stack`, context: { workspaceId, newHeadId } });
        const moved = next ? leaveStack(items, workspaceId, next.id) : disbandStack(items, workspaceId);
        const key = (moves: readonly StackMove[]) => moves.map(move => `${move.workspaceId}:${move.from}:${move.to}`).toSorted().join();
        if (expected && key(expected) !== key(moved)) throw new WorkspaceDomainError({ domain: 'workspace', code: 'WORKSPACE_REVISION_INVALID', message: `${head.name}'s stack changed since; nothing was changed`, context: { workspaceId } });
        const refusal = next ? leaveStackRefusal(items, workspaceId, next.id) : null;
        if (next && refusal) throw new WorkspaceDomainError({ domain: 'workspace', code: 'WORKSPACE_PHASE_RULE', message: `${next.name} can't head ${head.name}'s stack: ${refusal}. Move ${next.name} forward first, or pick another member.`, context: { workspaceId, newHeadId: next.id } });
        const carriers = this.listWorkspaces().filter(workspace => workspace.kind === 'worktree' && workspace.lifecycle !== 'deleting').map(workspace => ({ id: workspace.id, name: workspace.name, phase: workspace.phase ?? 'plan' }));
        const existing = new Map(Object.entries(relations));
        for (const move of moved) {
          const written = resolveWorkspaceRelations(move.workspaceId, { ...existing.get(move.workspaceId) ?? emptyRelations(), stackedOn: move.to }, carriers, existing);
          this.putRelations(move.workspaceId, written);
          existing.set(move.workspaceId, written);
        }
        return { moved, kept: [] };
      });
      return { status: 'ok', value };
    } catch (error) {
      if (error instanceof WorkspaceDomainError) return { status: 'error', failure: error.toJSON() };
      throw error;
    }
  }

  /** A stack change's Undo (`changeStack`'s `moved`), in one write: `putBack`. `workspaceId` is the head it changed. */
  undoStackChange(workspaceId: string, moved: readonly StackMove[]): StackRestack {
    return this.commit('workspace', workspaceId, () => {
      const project = this.requireProject();
      if (project.lifecycle === 'archived' || project.lifecycle === 'deleting') throw new Error(`Cannot change workspace relations of a ${project.lifecycle} project`);
      return this.putBack(moved);
    });
  }

  /** Initializes canonical base metadata only; never creates or acquires a checkout. */
  ensureBaseWorkspace(input: { userId: string; projectId: string }): CloudWorkspaceDefinition {
    if (input.userId !== this.env.ACCOUNT_ID) throw new Error('This team does not own this project authority');
    const project = this.requireProject();
    if (project.id !== input.projectId) throw new Error('Project identity mismatch');
    const existing = this.ctx.storage.sql.exec<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id=?', project.id).toArray()[0];
    if (existing) {
      if (existing.kind !== 'base' || existing.project_id !== project.id) throw new Error('Canonical base identity is occupied by another workspace');
      return workspaceDefinition(existing);
    }
    return this.commit('workspace', project.id, () => {
      if (this.ctx.storage.sql.exec('SELECT workspace_id FROM deleted_workspaces WHERE workspace_id=?', project.id).toArray().length) throw new Error('Deleted base identity cannot be republished');
      // Active describes the cloud definition, not an attached working copy.
      const lifecycle = project.lifecycle === 'cloud-only' ? 'active' : project.lifecycle;
      // A project of several repositories has its base workspace in their subfolders from the start; one of one
      // records no list (its repository at `.`).
      const repositories = project.repositories && project.repositories.length > 1 ? JSON.stringify(workspaceLayoutOf(project.repositories)) : null;
      this.ctx.storage.sql.exec(
        `INSERT INTO workspaces(workspace_id,project_id,kind,name,branch,phase,source_kind,source_ref,source_commit,lifecycle,goal_id,revision,archived_at,created_at,updated_at,repositories_json)
         VALUES(?,?,'base',?,?,NULL,'base',?,NULL,?,NULL,1,?,?,?,?)`,
        project.id, project.id, project.name, project.baseBranch, project.baseBranch, lifecycle, project.archivedAt, project.updatedAt, project.updatedAt, repositories,
      );
      return workspaceDefinition(this.ctx.storage.sql.exec<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id=?', project.id).one());
    });
  }

  /** Origin state is not an input: only `recordRemoteHeads` sets it, and a branch change clears it. The repository list
   * is recorded with the workspace's first write only. */
  putWorkspace(input: Omit<CloudWorkspaceDefinition, 'revision' | 'createdAt' | 'updatedAt' | 'archivedAt' | 'remote'> & {
    expectedRevision: number;
  }): CloudWorkspaceDefinition {
    return this.commit('workspace', input.id, () => {
    const project = this.requireProject();
    if (this.ctx.storage.sql.exec('SELECT workspace_id FROM deleted_workspaces WHERE workspace_id=?', input.id).toArray().length > 0) {
      throw new Error('Deleted workspace identity cannot be republished');
    }
    if (project.id !== input.projectId) throw new Error('Workspace project identity mismatch');
    if (project.lifecycle === 'archived' || project.lifecycle === 'deleting') {
      throw new Error(`Cannot write workspace for ${project.lifecycle} project`);
    }
    const current = this.ctx.storage.sql.exec<WorkspaceRow>(
      'SELECT * FROM workspaces WHERE workspace_id=?',
      input.id,
    ).toArray()[0];
    if ((current?.revision ?? 0) !== input.expectedRevision) {
      throw new Error(`Workspace revision conflict: expected ${input.expectedRevision}, actual ${current?.revision ?? 0}`);
    }
    const sourceCommit = cloudWorkspaceDefinitionSchema.shape.sourceCommit.parse(input.sourceCommit);
    if (current?.source_commit != null && current.source_commit !== sourceCommit) {
      throw new Error('Workspace source commit is immutable');
    }
    const now = new Date().toISOString();
    const revision = (current?.revision ?? 0) + 1;
    this.ctx.storage.sql.exec(
      `INSERT INTO workspaces(workspace_id,project_id,kind,name,branch,phase,source_kind,source_ref,lifecycle,goal_id,revision,archived_at,created_at,updated_at,source_commit,repositories_json)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         name=excluded.name,
         branch=excluded.branch,
         phase=excluded.phase,
         source_kind=excluded.source_kind,
         source_ref=excluded.source_ref,
         source_commit=excluded.source_commit,
         lifecycle=excluded.lifecycle,
         goal_id=excluded.goal_id,
         revision=excluded.revision,
         archived_at=excluded.archived_at,
         updated_at=excluded.updated_at,
         remote_head=CASE WHEN workspaces.branch=excluded.branch THEN workspaces.remote_head END,
         remote_checked_at=CASE WHEN workspaces.branch=excluded.branch THEN workspaces.remote_checked_at END,
         remote_behind=CASE WHEN workspaces.branch=excluded.branch THEN workspaces.remote_behind END`,
      input.id,
      input.projectId,
      input.kind,
      input.name,
      input.branch,
      input.phase,
      input.sourceKind,
      input.sourceRef,
      input.lifecycle,
      input.goalId,
      revision,
      input.lifecycle === 'archived' ? now : null,
      current?.created_at ?? now,
      now,
      sourceCommit,
      input.repositories ? JSON.stringify(workspaceRepositories(input)) : null,
    );
    return workspaceDefinition(this.ctx.storage.sql.exec<WorkspaceRow>(
      'SELECT * FROM workspaces WHERE workspace_id=?',
      input.id,
    ).one());
    });
  }

  async removeWorkspace(workspaceId: string): Promise<boolean> {
    const removed = this.commit('workspace', workspaceId, () => {
    const current = this.ctx.storage.sql.exec<WorkspaceRow>(
      'SELECT * FROM workspaces WHERE workspace_id=?',
      workspaceId,
    ).toArray()[0];
    if (!current) return false;
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO deleted_workspaces(workspace_id) VALUES(?)', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM canonical_sessions WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM artifact_scope_history WHERE scope_id IN (SELECT scope_id FROM artifact_scopes WHERE workspace_id=?)', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM artifact_scopes WHERE workspace_id=?', workspaceId);
    const removedAt = new Date().toISOString();
    this.ctx.storage.sql.exec('UPDATE artifact_shares SET revoked_at=? WHERE workspace_id=? AND revoked_at IS NULL', removedAt, workspaceId);
    this.ctx.storage.sql.exec("UPDATE operations SET dismissed_at=?,revision=revision+1,updated_at=? WHERE workspace_id=? AND state='failed' AND dismissed_at IS NULL", removedAt, removedAt, workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM hosted_routes WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspaces WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM workspace_relations WHERE workspace_id=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM stack_comparisons WHERE workspace_id=?', workspaceId);
    return true;
    });
    this.lfs.dropWorkspace(workspaceId);
    this.removeLooseLfs();
    await this.clearHostedPointers(workspaceId);
    return removed;
  }

  /** Which of these workspaces are archived, deleted or being deleted; all of them when the project is archived, being
   * deleted or gone. A workspace this project never held is not retired. */
  retiredWorkspaces(workspaceIds: readonly string[]): string[] {
    const project = this.getProject();
    if (!project || Object.hasOwn(RETIRED_LIFECYCLES, project.lifecycle)) return [...workspaceIds];
    return workspaceIds.filter(id => {
      const workspace = this.getWorkspace(id);
      if (workspace) return Object.hasOwn(RETIRED_LIFECYCLES, workspace.lifecycle);
      return this.ctx.storage.sql.exec('SELECT workspace_id FROM deleted_workspaces WHERE workspace_id=?', id).toArray().length > 0;
    });
  }

  /** The one read a workspace object seeds its local metadata from. A base workspace's definition is created on first use. */
  workspaceSeed(workspaceId: string): { project: CloudProjectSummary; workspace: CloudWorkspaceDefinition | null } | null {
    const project = this.getProject();
    if (!project || project.lifecycle === 'deleting') return null;
    return { project, workspace: workspaceId === project.id ? this.ensureBaseWorkspace({ userId: this.env.ACCOUNT_ID, projectId: project.id }) : this.getWorkspace(workspaceId) };
  }

  /** Where a workspace stands in the stacks, read from relation rows and definitions: its name, what it is stacked on
   * (null: nothing, so it may head a stack), and the members of the stack it heads, depth-first in the sidebar's order
   * (empty when it heads none). A member is every open workspace whose stack chain reaches it, a chain through an
   * archived workspace included; archived and deleting workspaces are no members. */
  workspaceStackRole(workspaceId: string): { name: string; stackedOn: string | null; members: { id: string; name: string }[] } {
    const relations = this.listWorkspaceRelations();
    const stackedOn = relations[workspaceId]?.stackedOn ?? null;
    const worktrees = this.listWorkspaces().filter(workspace => workspace.kind === 'worktree')
      .map(workspace => ({ id: workspace.id, name: workspace.name, phase: workspace.phase ?? null, open: workspace.lifecycle !== 'archived' && workspace.lifecycle !== 'deleting', stackedOn: relations[workspace.id]?.stackedOn ?? null }));
    const members = stackedOn === null ? stackBelow(worktrees, workspaceId).filter(member => member.open).map(member => ({ id: member.id, name: member.name })) : [];
    return { name: this.getWorkspace(workspaceId)?.name ?? workspaceId, stackedOn, members };
  }

  /** What the phase rule weighs a workspace's phase against: the open workspace it is stacked on and the open ones
   * stacked on it, read from relation rows and definitions only. Archived and deleting workspaces weigh nothing; one
   * without a phase (written before phases existed) is at the first phase. */
  workspaceStackPhases(workspaceId: string): { workspace: { id: string; name: string }; parent: PhaseCarrier | null; members: PhaseCarrier[] } {
    const open = new Map(this.listWorkspaces().filter(workspace => workspace.kind === 'worktree' && workspace.lifecycle !== 'deleting' && workspace.lifecycle !== 'archived')
      .map(workspace => [workspace.id, { id: workspace.id, name: workspace.name, phase: workspace.phase ?? 'plan' }]));
    const relations = this.listWorkspaceRelations();
    const parentId = relations[workspaceId]?.stackedOn ?? null;
    return {
      workspace: { id: workspaceId, name: this.getWorkspace(workspaceId)?.name ?? workspaceId },
      parent: (parentId === null ? undefined : open.get(parentId)) ?? null,
      members: Object.entries(relations).flatMap(([id, relation]) => relation.stackedOn === workspaceId ? open.get(id) ?? [] : []),
    };
  }

  /** Records a lifecycle the workspace object has already applied to itself. Repeating a recorded lifecycle returns it.
   * Archive reorganizes the stacks in the same write (`restackArchived`) and ends the workspace's URLs. */
  async commitWorkspaceLifecycle(workspaceId: string, lifecycle: WorkspaceLifecycle): Promise<CloudWorkspaceDefinition> {
    const recorded = this.commitWorkspaceChange(workspaceId, { lifecycle });
    if (lifecycle === 'archived') await this.clearHostedPointers(workspaceId);
    return recorded;
  }

  /** Records a phase the workspace object has already applied to itself. Repeating a recorded phase returns it. */
  commitWorkspacePhase(workspaceId: string, phase: WorkspacePhase): CloudWorkspaceDefinition {
    return this.commitWorkspaceChange(workspaceId, { phase });
  }

  /** The app of its drive a workspace opens with; null for none. */
  setWorkspaceOpensWith(workspaceId: string, app: string | null): CloudWorkspaceDefinition {
    const opensWith = cloudWorkspaceDefinitionSchema.shape.opensWith.parse(app ?? undefined) ?? null;
    const current = this.getWorkspace(workspaceId);
    if (!current || current.kind === 'base') throw new Error('Only a workspace opens with an app');
    if (current.lifecycle !== 'active') throw new Error(`Workspace ${current.name} is ${current.lifecycle}`);
    if ((current.opensWith ?? null) === opensWith) return current;
    return this.commit('workspace', workspaceId, () => {
      this.ctx.storage.sql.exec('UPDATE workspaces SET opens_with=?,revision=revision+1,updated_at=? WHERE workspace_id=?', opensWith, new Date().toISOString(), workspaceId);
      return workspaceDefinition(this.ctx.storage.sql.exec<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id=?', workspaceId).one());
    });
  }

  /** Pins a workspace beside the project agent, or puts it back in its phase, for everybody. */
  setWorkspacePinned(workspaceId: string, pinned: boolean): CloudWorkspaceDefinition {
    const current = this.getWorkspace(workspaceId);
    if (!current || current.kind === 'base') throw new Error('Only a workspace is pinned');
    if (current.lifecycle === 'archived' || current.lifecycle === 'deleting') throw new Error(`Workspace ${current.name} is ${current.lifecycle}`);
    if ((current.pinned ?? false) === pinned) return current;
    return this.commit('workspace', workspaceId, () => {
      this.ctx.storage.sql.exec('UPDATE workspaces SET pinned=?,revision=revision+1,updated_at=? WHERE workspace_id=?', pinned ? '1' : null, new Date().toISOString(), workspaceId);
      return workspaceDefinition(this.ctx.storage.sql.exec<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id=?', workspaceId).one());
    });
  }

  /** Changes what a workspace is called; its id and branch stay. The base workspace is named after its project. */
  renameWorkspace(workspaceId: string, name: string): CloudWorkspaceDefinition {
    const renamed = cloudWorkspaceDefinitionSchema.shape.name.parse(name.trim());
    const current = this.getWorkspace(workspaceId);
    if (!current) throw new Error(`Workspace ${workspaceId} does not exist`);
    if (current.kind === 'base') throw new Error('The base workspace is named after its project');
    if (current.lifecycle === 'deleting') throw new Error(`Workspace ${current.name} is being deleted`);
    if (current.name === renamed) return current;
    return this.commit('workspace', workspaceId, () => {
      const project = this.requireProject();
      if (project.lifecycle === 'archived' || project.lifecycle === 'deleting') throw new Error(`Cannot rename a workspace of a ${project.lifecycle} project`);
      this.ctx.storage.sql.exec('UPDATE workspaces SET name=?,revision=revision+1,updated_at=? WHERE workspace_id=?', renamed, new Date().toISOString(), workspaceId);
      return workspaceDefinition(this.ctx.storage.sql.exec<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id=?', workspaceId).one());
    });
  }

  /** The workspace object owns its lifecycle and phase; this row is the listing's copy, so the newest change wins. */
  private commitWorkspaceChange(workspaceId: string, change: { lifecycle: WorkspaceLifecycle } | { phase: WorkspacePhase }): CloudWorkspaceDefinition {
    const current = this.getWorkspace(workspaceId);
    if (!current) throw new Error(`Workspace ${workspaceId} does not exist`);
    if ('lifecycle' in change ? current.lifecycle === change.lifecycle : current.phase === change.phase) return current;
    return this.commit('workspace', workspaceId, () => {
      const now = new Date().toISOString();
      if ('lifecycle' in change) {
        this.ctx.storage.sql.exec('UPDATE workspaces SET lifecycle=?,archived_at=?,revision=revision+1,updated_at=? WHERE workspace_id=?', change.lifecycle, change.lifecycle === 'archived' ? now : null, now, workspaceId);
        if (change.lifecycle === 'archived') this.restackArchived(workspaceId);
      } else this.ctx.storage.sql.exec('UPDATE workspaces SET phase=?,revision=revision+1,updated_at=? WHERE workspace_id=?', change.phase, now, workspaceId);
      return workspaceDefinition(this.ctx.storage.sql.exec<WorkspaceRow>('SELECT * FROM workspaces WHERE workspace_id=?', workspaceId).one());
    });
  }

  async deleteProject(expectedRevision: number): Promise<CloudProjectSummary> {
    const deleted = this.commit('project', null, () => {
    const project = this.requireProject();
    if (project.role === GITSPACE_SOURCE_PROJECT_ROLE) throw new Error('The built-in GitSpace project cannot be deleted. Release its machine caches instead.');
    // A retry must finish vault cleanup even when the original caller never received
    // the revision produced by the durable deletion tombstone.
    if (project.lifecycle === 'deleting') return project;
    if (project.revision !== expectedRevision) {
      throw new Error(`Project revision conflict: expected ${expectedRevision}, actual ${project.revision}`);
    }
    this.ctx.storage.sql.exec('DELETE FROM canonical_sessions');
    this.ctx.storage.sql.exec('DELETE FROM artifact_scope_history');
    this.ctx.storage.sql.exec('DELETE FROM artifact_scopes');
    this.ctx.storage.sql.exec('UPDATE artifact_shares SET revoked_at=? WHERE revoked_at IS NULL', new Date().toISOString());
    this.ctx.storage.sql.exec('DELETE FROM artifact_promotions');
    this.ctx.storage.sql.exec('DELETE FROM hosted_routes');
    this.ctx.storage.sql.exec('DELETE FROM workspaces');
    this.ctx.storage.sql.exec('DELETE FROM project_mcp_grants');
    this.ctx.storage.sql.exec('DELETE FROM own_mcp_grants');
    this.ctx.storage.sql.exec('DELETE FROM environment_revisions');
    this.ctx.storage.sql.exec(`UPDATE ${ENVIRONMENT_REVISION_STATE} SET import_state='pending',imported_commit=NULL,imported_at=NULL,lifecycle_retired_at=NULL`);
    this.ctx.storage.sql.exec(
      'UPDATE project SET lifecycle=?,revision=revision+1,archived_at=NULL,updated_at=?',
      'deleting', new Date().toISOString(),
    );
    return this.requireProject();
    });
    await this.clearHostedPointers(null);
    // Revoke canonical authority first: interrupted cleanup can only retain an
    // assignment that blocks profile deletion, never authorize a deleted project.
    const vault = accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID);
    await vault.removeProjectInference(deleted.id);
    // Its revisions are gone, so its open proposals' Needs-you rows resolve.
    await acrossRelease(() => vault.resolveEnvironmentProposals({ projectId: deleted.id, by: `project:${deleted.id}`, resolution: 'project deleted' }));
    return deleted;
  }

  createOperation(input: {
    projectId: string;
    workspaceId: string | null;
    kind: string;
    steps: Array<{ id: string; label: string }>;
    createdBy: string;
  }): CloudProjectOperation {
    return this.commit('operation', input.workspaceId, () => {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const steps: CloudProjectOperation['steps'] = input.steps.map((step) => ({
      ...step,
      state: 'queued',
      message: null,
      updatedAt: now,
    }));
    this.ctx.storage.sql.exec(
      'INSERT INTO operations(operation_id,project_id,workspace_id,kind,state,steps_json,error,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id,
      input.projectId,
      input.workspaceId,
      input.kind,
      'queued',
      JSON.stringify(steps),
      null,
      1,
      input.createdBy,
      now,
      now,
    );
    return this.getOperation(id);
    });
  }

  getOperation(id: string): CloudProjectOperation {
    return projectOperation(this.ctx.storage.sql.exec<OperationRow>(
      'SELECT * FROM operations WHERE operation_id=?',
      id,
    ).one());
  }

  /** Newest operation of one kind for one workspace, served by `operations_workspace_kind`. */
  latestWorkspaceOperation(workspaceId: string, kind: string): CloudProjectOperation | null {
    const row = this.ctx.storage.sql.exec<OperationRow>('SELECT * FROM operations WHERE workspace_id=? AND kind=? ORDER BY created_at DESC LIMIT 1', workspaceId, kind).toArray()[0];
    return row ? projectOperation(row) : null;
  }

  listOperations(): CloudProjectOperation[] {
    return this.ctx.storage.sql.exec<OperationRow>(
      'SELECT * FROM operations ORDER BY created_at DESC',
    ).toArray().map(projectOperation);
  }

  /** One request owns an operation and records its progress; the newest write wins. */
  updateOperation(input: {
    id: string;
    state: ProjectOperationState;
    steps: CloudProjectOperation['steps'];
    error: string | null;
  }): CloudProjectOperation {
    return this.commit('operation', input.id, () => {
    this.ctx.storage.sql.exec(
      'UPDATE operations SET state=?,steps_json=?,error=?,revision=revision+1,updated_at=? WHERE operation_id=?',
      input.state,
      JSON.stringify(input.steps),
      input.error,
      new Date().toISOString(),
      input.id,
    );
    return this.getOperation(input.id);
    });
  }

  /** Records an operation that runs in the background with `request`, and wakes the alarm that runs it: the caller's
   * request returns with it queued. */
  async queueOperation(input: { projectId: string; workspaceId: string | null; kind: string; steps: Array<{ id: string; label: string }>; summary: string | null; stays?: string | null; request: unknown; createdBy: string }): Promise<CloudProjectOperation> {
    const operation = this.commit('operation', input.workspaceId, () => {
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      const steps: CloudProjectOperation['steps'] = input.steps.map(step => ({ ...step, state: 'queued', message: null, updatedAt: now }));
      this.ctx.storage.sql.exec(
        'INSERT INTO operations(operation_id,project_id,workspace_id,kind,state,steps_json,error,input_json,summary,stays,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, input.projectId, input.workspaceId, input.kind, 'queued', JSON.stringify(steps), null, JSON.stringify(input.request ?? null), input.summary, input.stays ?? null, 1, input.createdBy, now, now,
      );
      return this.getOperation(id);
    });
    await this.armAlarm();
    this.wakeDrain?.();
    return operation;
  }

  /** The request a background operation runs with; null for one a request ran itself. */
  operationRequest(id: string): unknown {
    const row = this.ctx.storage.sql.exec<{ input_json: string | null }>('SELECT input_json FROM operations WHERE operation_id=?', id).toArray()[0];
    return row?.input_json ? JSON.parse(row.input_json) : null;
  }

  /** All background operations still to run in FIFO order: queued, or running when cut off by a release or reset. */
  pendingOperations(): CloudProjectOperation[] {
    return this.ctx.storage.sql.exec<OperationRow>(
      "SELECT * FROM operations WHERE input_json IS NOT NULL AND state IN ('queued','running') ORDER BY created_at, rowid",
    ).toArray().map(projectOperation);
  }

  /** The oldest background operation still to run: queued, or running when its run was cut off (a release, a reset). */
  nextQueuedOperation(): CloudProjectOperation | null {
    return this.pendingOperations()[0] ?? null;
  }

  /** Each worktree's stack or source parent workspace id (null when independent). */
  private workspaceParentMap(): Map<string, string | null> {
    const relations = this.listWorkspaceRelations();
    const parents = new Map<string, string | null>();
    for (const workspace of this.listWorkspaces()) {
      if (workspace.kind !== 'worktree') continue;
      const stackedOn = relations[workspace.id]?.stackedOn ?? null;
      const sourceParent = workspace.sourceKind === 'workspace' ? workspace.sourceRef : null;
      parents.set(workspace.id, stackedOn ?? sourceParent);
    }
    return parents;
  }
  /** The operations views show: queued or running, failed and not dismissed nor run again since, or finished within
   * `RECENT_OPERATION_MS`. Only background operations: ones a request ran itself ended with that request. A failure
   * that a later operation of its kind on its target followed is superseded, however long ago that one finished: it
   * came back red once its retry left the recent list. */
  visibleOperations(): CloudProjectOperation[] {
    const recent = new Date(Date.now() - RECENT_OPERATION_MS).toISOString();
    return this.ctx.storage.sql.exec<OperationRow>(
      `SELECT * FROM operations AS failure WHERE input_json IS NOT NULL AND dismissed_at IS NULL AND (state != 'succeeded' OR updated_at >= ?)
        AND NOT (state = 'failed' AND EXISTS (SELECT 1 FROM operations AS later WHERE later.input_json IS NOT NULL AND later.kind = failure.kind
          AND later.workspace_id IS failure.workspace_id AND later.created_at > failure.created_at))
        AND NOT (state = 'failed' AND workspace_id IS NOT NULL AND EXISTS (SELECT 1 FROM deleted_workspaces AS deleted WHERE deleted.workspace_id = failure.workspace_id))
        ORDER BY created_at DESC LIMIT 100`, recent,
    ).toArray().map(projectOperation);
  }

  dismissOperation(id: string): void {
    this.commit('operation', id, () => {
      this.ctx.storage.sql.exec('UPDATE operations SET dismissed_at=?,revision=revision+1,updated_at=? WHERE operation_id=? AND dismissed_at IS NULL', new Date().toISOString(), new Date().toISOString(), id);
    });
  }

  getCanonicalSession(sessionId: string): CanonicalSession | null {
    const row = this.ctx.storage.sql.exec<CanonicalSessionRow>(
      'SELECT * FROM canonical_sessions WHERE session_id=?',
      sessionId,
    ).toArray()[0];
    return row ? canonicalSession(row) : null;
  }

  listCanonicalSessions(): CanonicalSession[] {
    return this.ctx.storage.sql.exec<CanonicalSessionRow>(
      'SELECT * FROM canonical_sessions ORDER BY created_at,session_id',
    ).toArray().map(canonicalSession);
  }

  getArtifactScope(scopeId: string): CanonicalArtifactScope | null {
    const row = this.ctx.storage.sql.exec<ArtifactScopeRow>(
      'SELECT * FROM artifact_scopes WHERE scope_id=?',
      scopeId,
    ).toArray()[0];
    return row ? artifactScope(row) : null;
  }

  listArtifactScopes(): CanonicalArtifactScope[] {
    return this.ctx.storage.sql.exec<ArtifactScopeRow>(
      'SELECT * FROM artifact_scopes ORDER BY scope_id',
    ).toArray().map(artifactScope);
  }

  /** The generation of `workspaceId`'s drive scope that was current at `asOf` (ISO time): the latest committed at or
   * before it. A time before the scope's history reads its oldest recorded generation; a scope with no history row
   * (none written since history began) has only its current generation, committed at its `updatedAt`. Null when the
   * workspace has no scope. */
  artifactScopeAt(workspaceId: string, asOf: string): ArtifactScopeAt | null {
    const time = new Date(asOf);
    if (Number.isNaN(time.getTime())) throw new Error(`asOf is not a time: ${asOf}`);
    // Committed times are stored as `toISOString()` text, so they compare as text in that form.
    const at = time.toISOString();
    const current = this.ctx.storage.sql.exec<ArtifactScopeRow>('SELECT * FROM artifact_scopes WHERE workspace_id=?', workspaceId).toArray()[0];
    if (!current) return null;
    const select = 'SELECT generation,manifest_hash,committed_at FROM artifact_scope_history WHERE scope_id=?';
    const row = this.ctx.storage.sql.exec<ArtifactScopeHistoryRow>(`${select} AND committed_at<=? ORDER BY generation DESC LIMIT 1`, current.scope_id, at).toArray()[0]
      ?? this.ctx.storage.sql.exec<ArtifactScopeHistoryRow>(`${select} ORDER BY generation LIMIT 1`, current.scope_id).toArray()[0];
    const scope = row
      ? { id: current.scope_id, workspaceId, generation: row.generation, manifestHash: row.manifest_hash, updatedAt: row.committed_at }
      : artifactScope(current);
    return { scope, historyStartsAt: scope.updatedAt <= at ? null : scope.updatedAt };
  }

  /** The generations of `workspaceId`'s drive scope among which the one that wrote a file at `writtenAt` stands, oldest
   * first: those committed at that time or later (the first `limit`), led by the one before them. A write commits at
   * its own time, or at the scope's last committed time when the writer's clock was behind it. */
  artifactScopesAround(workspaceId: string, writtenAt: string, limit: number): CanonicalArtifactScope[] {
    const rows = this.ctx.storage.sql.exec<ArtifactScopeHistoryRow & { scope_id: CanonicalArtifactScope['id'] }>(
      `SELECT scope_id,generation,manifest_hash,committed_at FROM artifact_scope_history
       WHERE scope_id=(SELECT scope_id FROM artifact_scopes WHERE workspace_id=?1)
         AND generation>=COALESCE((SELECT MAX(generation) FROM artifact_scope_history
           WHERE scope_id=(SELECT scope_id FROM artifact_scopes WHERE workspace_id=?1) AND committed_at<?2),0)
       ORDER BY generation LIMIT ?3`, workspaceId, writtenAt, limit + 1).toArray();
    return rows.map((row) => ({ id: row.scope_id, workspaceId, generation: row.generation, manifestHash: row.manifest_hash, updatedAt: row.committed_at }));
  }

  /** Moves a scope to `generation`. `committedAt` is the writer's time just before this call: the times drive reads
   * are asked at come from the workspace side (scripts, transcript entries), whose clock this object does not share.
   * The scope's `updatedAt` and its history row take it, or the scope's last committed time when that is later, so a
   * scope's generations and committed times run in the same order. */
  putArtifactScope(input: Omit<CanonicalArtifactScope, 'updatedAt'> & {
    expectedGeneration: number;
    committedAt: string;
  }): CanonicalArtifactScope {
    return this.commit('artifact', input.workspaceId, () => {
    const current = this.getArtifactScope(input.id);
    if ((current?.generation ?? 0) !== input.expectedGeneration) {
      throw new Error(`Artifact scope generation conflict: expected ${input.expectedGeneration}, actual ${current?.generation ?? 0}`);
    }
    if (input.generation < input.expectedGeneration) {
      throw new Error('Artifact scope generation cannot move backward');
    }
    const written = new Date(input.committedAt);
    if (Number.isNaN(written.getTime())) throw new Error(`committedAt is not a time: ${input.committedAt}`);
    // A scope's first history row comes with the generation it replaces: the current one, committed at its
    // `updated_at`, or for a new scope the empty generation 0, empty since its workspace was created.
    if (this.ctx.storage.sql.exec('SELECT 1 FROM artifact_scope_history WHERE scope_id=? LIMIT 1', input.id).toArray().length === 0) {
      this.ctx.storage.sql.exec(
        'INSERT INTO artifact_scope_history VALUES(?,?,?,?)',
        input.id,
        current?.generation ?? 0,
        current?.manifestHash ?? null,
        current?.updatedAt ?? this.ctx.storage.sql.exec<{ created_at: string }>('SELECT created_at FROM workspaces WHERE workspace_id=?', input.workspaceId).toArray()[0]?.created_at ?? written.toISOString(),
      );
    }
    const last = this.ctx.storage.sql.exec<{ committed_at: string }>('SELECT committed_at FROM artifact_scope_history WHERE scope_id=? ORDER BY generation DESC LIMIT 1', input.id).one().committed_at;
    const committed = written.toISOString() > last ? written.toISOString() : last;
    this.ctx.storage.sql.exec(
      `INSERT INTO artifact_scopes VALUES(?,?,?,?,?)
       ON CONFLICT(scope_id) DO UPDATE SET
         workspace_id=excluded.workspace_id,
         generation=excluded.generation,
         manifest_hash=excluded.manifest_hash,
         updated_at=excluded.updated_at`,
      input.id,
      input.workspaceId,
      input.generation,
      input.manifestHash,
      committed,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO artifact_scope_history VALUES(?,?,?,?)
       ON CONFLICT(scope_id, generation) DO UPDATE SET manifest_hash=excluded.manifest_hash, committed_at=excluded.committed_at`,
      input.id,
      input.generation,
      input.manifestHash,
      committed,
    );
    return this.getArtifactScope(input.id)!;
    });
  }

  commitArtifactCopies(input: Parameters<ProjectAuthorityDO['putArtifactScope']>[0], copies: ArtifactCopyRecord[]): CanonicalArtifactScope {
    const project = this.requireProject();
    if (input.workspaceId !== project.id || input.generation !== input.expectedGeneration + 1 || copies.length === 0) {
      throw new Error('Copies must advance the project artifact scope once');
    }
    return this.commit('artifact', input.workspaceId, () => {
      const scope = this.putArtifactScope(input);
      for (const copy of copies) {
        if (copy.destinationScopeId !== scope.id || copy.destinationGeneration !== scope.generation) throw new Error('Copy provenance does not match its committed scope');
        this.ctx.storage.sql.exec('INSERT INTO artifact_copies VALUES(?,?)', copy.id, JSON.stringify(copy));
      }
      this.appendEvent({ scope: 'artifact', entity: 'artifact', entityId: scope.id, revision: scope.generation, operation: 'updated', payload: { spaceId: project.id } });
      return scope;
    });
  }

  listArtifactCopies(): ArtifactCopyRecord[] {
    return this.ctx.storage.sql.exec<{ provenance_json: string }>('SELECT provenance_json FROM artifact_copies ORDER BY copy_id').toArray().map((row) => JSON.parse(row.provenance_json) as ArtifactCopyRecord);
  }

  /** `by`: who makes the link, whose leaving ends it (`endSharesOf`); a worker on the release before it names nobody. */
  createArtifactShare(record: ArtifactShareRecord, by: string | null = null): ArtifactShareRecord {
    return this.commit('artifact', record.workspaceId, () => {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(record.token) || !/^sha256:[a-f0-9]{64}$/u.test(record.hash) || record.revokedAt !== null
      || (record.expiresAt !== null && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now()))) {
      throw new Error('Artifact share token, hash, or expiry is invalid');
    }
    this.ctx.storage.sql.exec('INSERT INTO artifact_shares VALUES(?,?,?,?,?,?)', record.token, record.workspaceId, record.path, record.expiresAt, null, JSON.stringify(record));
    if (by !== null) this.ctx.storage.sql.exec('INSERT INTO share_makers(token,principal_id) VALUES(?,?)', record.token, by);
    return record;
    });
  }

  getArtifactShare(token: string, now = new Date().toISOString()): ArtifactShareRecord | null {
    const row = this.ctx.storage.sql.exec<{ record_json: string }>(
      'SELECT record_json FROM artifact_shares WHERE token=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)', token, now,
    ).toArray()[0];
    return row ? JSON.parse(row.record_json) as ArtifactShareRecord : null;
  }

  listArtifactShares(workspaceId: string, path: string): ArtifactShareRecord[] {
    return this.ctx.storage.sql.exec<{ record_json: string }>(
      'SELECT record_json FROM artifact_shares WHERE workspace_id=? AND path=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?) ORDER BY token',
      workspaceId, path, new Date().toISOString(),
    ).toArray().map((row) => JSON.parse(row.record_json) as ArtifactShareRecord);
  }

  revokeArtifactShare(token: string, workspaceIds: string[]): boolean {
    return this.commit('artifact', null, () => {
    const record = this.getArtifactShare(token);
    if (!record || !workspaceIds.includes(record.workspaceId)) return false;
    this.ctx.storage.sql.exec('UPDATE artifact_shares SET revoked_at=? WHERE token=? AND revoked_at IS NULL', new Date().toISOString(), token);
    return true;
    });
  }

  /** A shared guide's workspace state is kept in `guide_share_states`, out of the strict `record_json` older workers
   * parse, and joined back on reads. `by`: as `createArtifactShare`'s. */
  createGuideShare(record: GuideShareRecord, by: string | null = null): GuideShareRecord {
    const parsed = guideShareRecordSchema.parse(record);
    if (parsed.expiresAt !== null && Date.parse(parsed.expiresAt) <= Date.now()) throw new Error('Choose an expiry in the future');
    const { state, ...guide } = parsed.guide;
    const json = JSON.stringify({ ...parsed, guide });
    if (json.length > GUIDE_SHARE_MAX_BYTES) throw new Error('This Review Guide is too large to share');
    return this.commit('guide-share', parsed.workspaceId, () => {
      this.ctx.storage.sql.exec('INSERT INTO guide_shares VALUES(?,?,?,?,?)', parsed.token, parsed.workspaceId, parsed.expiresAt, null, json);
      if (state) this.ctx.storage.sql.exec('INSERT INTO guide_share_states(token,state_json) VALUES(?,?)', parsed.token, JSON.stringify(state));
      if (by !== null) this.ctx.storage.sql.exec('INSERT INTO share_makers(token,principal_id) VALUES(?,?)', parsed.token, by);
      return parsed;
    });
  }

  getGuideShare(token: string): GuideShareRecord | null {
    const row = this.ctx.storage.sql.exec<GuideShareRow>(
      'SELECT g.record_json,s.state_json FROM guide_shares g LEFT JOIN guide_share_states s ON s.token=g.token WHERE g.token=? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>?)', token, new Date().toISOString(),
    ).toArray()[0];
    return row ? guideShareOf(row) : null;
  }

  listGuideShares(workspaceId: string): GuideShareRecord[] {
    return this.ctx.storage.sql.exec<GuideShareRow>(
      'SELECT g.record_json,s.state_json FROM guide_shares g LEFT JOIN guide_share_states s ON s.token=g.token WHERE g.workspace_id=? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>?) ORDER BY g.rowid',
      workspaceId, new Date().toISOString(),
    ).toArray().map(guideShareOf);
  }

  revokeGuideShare(token: string, workspaceId: string): boolean {
    return this.commit('guide-share', workspaceId, () =>
      this.ctx.storage.sql.exec('UPDATE guide_shares SET revoked_at=? WHERE token=? AND workspace_id=? AND revoked_at IS NULL', new Date().toISOString(), token, workspaceId).rowsWritten > 0);
  }

  /** Ends every artifact and guide link `principalId` made in this project. Answers the files and guides whose links
   * ended, by their link's token; none the next time. */
  endSharesOf(principalId: string): { token: string; name: string }[] {
    const { sql } = this.ctx.storage;
    const now = new Date().toISOString();
    const files = sql.exec<{ token: string; name: string }>('SELECT s.token,s.path AS name FROM artifact_shares s JOIN share_makers m ON m.token=s.token WHERE m.principal_id=? AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at>?)', principalId, now).toArray();
    const guides = sql.exec<{ token: string; name: string }>("SELECT g.token,json_extract(g.record_json,'$.guide.title') AS name FROM guide_shares g JOIN share_makers m ON m.token=g.token WHERE m.principal_id=? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>?)", principalId, now).toArray();
    if (files.length === 0 && guides.length === 0) return [];
    return this.commit('artifact', null, () => {
      for (const { token } of files) sql.exec('UPDATE artifact_shares SET revoked_at=? WHERE token=?', now, token);
      for (const { token } of guides) sql.exec('UPDATE guide_shares SET revoked_at=? WHERE token=?', now, token);
      return [...files, ...guides];
    });
  }

  getArtifactPromotion(id: string): CanonicalArtifactPromotion | null {
    const row = this.ctx.storage.sql.exec<ArtifactPromotionRow>(
      'SELECT * FROM artifact_promotions WHERE operation_id=?',
      id,
    ).toArray()[0];
    return row ? artifactPromotion(row) : null;
  }

  listArtifactPromotions(): CanonicalArtifactPromotion[] {
    return this.ctx.storage.sql.exec<ArtifactPromotionRow>(
      'SELECT * FROM artifact_promotions ORDER BY updated_at,operation_id',
    ).toArray().map(artifactPromotion);
  }

  listHostedRoutes(now = new Date().toISOString()): HostedServiceRoute[] {
    // Retain expired leases as generation fences; only live routes are returned.
    return this.ctx.storage.sql.exec<HostedRouteRow>(
      'SELECT * FROM hosted_routes WHERE lease_expires_at>? ORDER BY hostname', now,
    ).toArray().map(hostedRoute);
  }

  /** Workspace URL pointers, mirrored from the hosted route registry that decides them. */
  listHostedPointers(): HostedServicePointer[] {
    return this.ctx.storage.sql.exec<{ pointer_json: string }>('SELECT pointer_json FROM hosted_pointers ORDER BY hostname').toArray()
      .map(row => hostedServicePointerSchema.parse(JSON.parse(row.pointer_json)));
  }

  /** A workspace's running http services at their workspace URLs, by name, each with the machine its pointer names. */
  workspaceServices(workspaceId: string): WorkspaceServiceUrl[] {
    const pointers = new Map(this.listHostedPointers().map(pointer => [pointer.hostname, pointer]));
    return this.listHostedRoutes().filter(route => route.workspaceId === workspaceId && hostedServiceUrlKind(route.hostname) === 'workspace')
      .map(route => ({ name: route.hostname.split('--')[0] ?? route.serviceName, url: `https://${route.hostname}`, port: route.port, machine: pointers.get(route.hostname)?.machineLabel ?? route.machineId }));
  }

  /** What a workspace's instructions read from the project each turn, in one call. `environment`: the current
   * Environment revision's number, Instructions (Base) and variants; null before one is saved. */
  instructionContext(workspaceId: string): { project: CloudProjectSummary | null; workspace: CloudWorkspaceDefinition | null; services: WorkspaceServiceUrl[]; environment: { n: number; instructions: string; variants: EnvironmentVariants | null } | null } {
    const environment = this.currentEnvironment();
    return { project: this.getProject(), workspace: this.getWorkspace(workspaceId), services: this.workspaceServices(workspaceId), environment: environment && { n: environment.n, instructions: environment.snapshot.instructions, variants: environment.snapshot.variants ?? null } };
  }

  /** The current Environment revision: the saved one with the highest number; null before one is saved. A proposal is
   * never current. */
  currentEnvironment(): EnvironmentRevision | null {
    const current = this.ctx.storage.sql.exec<EnvironmentRevisionRow>("SELECT * FROM environment_revisions WHERE state='saved' ORDER BY n DESC LIMIT 1").toArray()[0];
    return current ? environmentRevisionOf(current) : null;
  }

  /** When the project's lifecycle was retired (its first saved or approved Environment revision); null until then. */
  lifecycleRetiredAt(): number | null {
    return this.ctx.storage.sql.exec<{ lifecycle_retired_at: number | null }>(`SELECT lifecycle_retired_at FROM ${ENVIRONMENT_REVISION_STATE} WHERE id=1`).one().lifecycle_retired_at;
  }

  /** Records a route the hosted route registry accepted, with the pointer it holds for a workspace URL. A machine URL keeps its first live owner. */
  leaseHostedRoute(input: Omit<HostedServiceRoute, 'updatedAt'>, pointer: HostedServicePointer | null): HostedServiceRoute {
    return this.commit('service', input.workspaceId, () => {
    const now = new Date().toISOString();
    if (input.leaseExpiresAt <= now) throw new Error('Hosted route lease must expire in the future');
    const current = this.ctx.storage.sql.exec<HostedRouteRow>('SELECT * FROM hosted_routes WHERE hostname=?', input.hostname).toArray()[0];
    if (current) {
      const sameOwner = current.machine_id === input.machineId && current.workspace_id === input.workspaceId && current.service_name === input.serviceName && current.source === input.source;
      const ownerFenced = hostedServiceUrlKind(input.hostname) === 'machine';
      if ((ownerFenced && !sameOwner && current.lease_expires_at > now) || (sameOwner && input.generation < current.generation)) throw new Error('Hosted route lease owner or generation conflict');
    }
    if (pointer) this.ctx.storage.sql.exec(
      'INSERT INTO hosted_pointers VALUES(?,?,?) ON CONFLICT(hostname) DO UPDATE SET workspace_id=excluded.workspace_id, pointer_json=excluded.pointer_json',
      pointer.hostname, pointer.workspaceId, JSON.stringify(pointer),
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO hosted_routes VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(hostname) DO UPDATE SET
         workspace_id=excluded.workspace_id,
         service_name=excluded.service_name,
         machine_id=excluded.machine_id,
         ingress=excluded.ingress,
         port_name=excluded.port_name,
         port=excluded.port,
         generation=excluded.generation,
         lease_expires_at=excluded.lease_expires_at,
         health=excluded.health,
         updated_at=excluded.updated_at,
         source=excluded.source`,
      input.hostname,
      input.workspaceId,
      input.serviceName,
      input.machineId,
      input.ingress,
      input.portName,
      input.port,
      input.generation,
      input.leaseExpiresAt,
      input.health,
      now,
      input.source,
    );
    return this.listHostedRoutes(now).find((route) => route.hostname === input.hostname)!;
    });
  }

  releaseHostedRoute(hostname: string, machineId: string, generation: number): boolean {
    return this.commit('service', hostname, () => {
    return this.ctx.storage.sql.exec(
      "UPDATE hosted_routes SET lease_expires_at='1970-01-01T00:00:00.000Z' WHERE hostname=? AND machine_id=? AND generation=? AND lease_expires_at>? RETURNING hostname",
      hostname,
      machineId,
      generation,
      new Date().toISOString(),
    ).toArray().length > 0;
    });
  }

  /** Machines detached from a workspace serve its URLs no more: each registry ends its route to them, its pointer at them
   * and the shares on it (`HostedRouteRegistryDO.endMachine`), then the mirrors. A failure leaves them for a retry. */
  async endMachineRoutes(workspaceId: string, machineIds: readonly string[]): Promise<void> {
    const { sql } = this.ctx.storage;
    for (const machineId of machineIds) {
      const hostnames = sql.exec<{ hostname: string }>(
        "SELECT hostname FROM hosted_pointers WHERE workspace_id=? AND json_extract(pointer_json,'$.machineId')=? UNION SELECT hostname FROM hosted_routes WHERE workspace_id=? AND machine_id=?", workspaceId, machineId, workspaceId, machineId,
      ).toArray().map(row => row.hostname);
      if (!hostnames.length) continue;
      await Promise.all(hostnames.map(hostname => acrossRelease(() => this.env.HOSTED_ROUTES.getByName(hostname).endMachine(this.env.ACCOUNT_ID, workspaceId, machineId))));
      this.commit('service', workspaceId, () => {
        sql.exec("DELETE FROM hosted_pointers WHERE workspace_id=? AND json_extract(pointer_json,'$.machineId')=?", workspaceId, machineId);
        sql.exec('DELETE FROM hosted_routes WHERE workspace_id=? AND machine_id=?', workspaceId, machineId);
      });
    }
  }

  /** Mirrors the workspace URLs a workspace registered signed callers on (a URL another workspace holds stays its); returns all of this workspace's. */
  addHostedIngress(workspaceId: string, hostnames: string[]): string[] {
    return this.commit('service', workspaceId, () => {
    for (const hostname of hostnames) this.ctx.storage.sql.exec('INSERT INTO hosted_ingress(hostname, workspace_id) VALUES(?,?) ON CONFLICT(hostname) DO NOTHING', hostname, workspaceId);
    return this.ctx.storage.sql.exec<{ hostname: string }>('SELECT hostname FROM hosted_ingress WHERE workspace_id=? ORDER BY hostname', workspaceId).toArray().map(row => row.hostname);
    });
  }

  removeHostedIngress(workspaceId: string, hostnames: string[]): void {
    this.commit('service', workspaceId, () => {
    for (const hostname of hostnames) this.ctx.storage.sql.exec('DELETE FROM hosted_ingress WHERE hostname=? AND workspace_id=?', hostname, workspaceId);
    });
  }

  /** Ends workspace URLs (one workspace's, or every one when null): each registry drops the pointer and signed callers, the
   * vault the workspace's service token keys, then the mirrors. */
  private async clearHostedPointers(workspaceId: string | null): Promise<void> {
    const rows = (workspaceId === null
      ? this.ctx.storage.sql.exec<{ hostname: string; workspace_id: string }>('SELECT hostname, workspace_id FROM hosted_pointers UNION SELECT hostname, workspace_id FROM hosted_ingress')
      : this.ctx.storage.sql.exec<{ hostname: string; workspace_id: string }>('SELECT hostname, workspace_id FROM hosted_pointers WHERE workspace_id=? UNION SELECT hostname, workspace_id FROM hosted_ingress WHERE workspace_id=?', workspaceId, workspaceId)).toArray();
    await Promise.all(rows.map(row => this.env.HOSTED_ROUTES.getByName(row.hostname).clear(this.env.ACCOUNT_ID, row.workspace_id)));
    const ingress = this.ctx.storage.sql.exec<{ workspace_id: string }>(workspaceId === null ? 'SELECT DISTINCT workspace_id FROM hosted_ingress' : 'SELECT DISTINCT workspace_id FROM hosted_ingress WHERE workspace_id=?', ...(workspaceId === null ? [] : [workspaceId])).toArray();
    await Promise.all(ingress.map(row => accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).deleteServiceTokens(row.workspace_id)));
    for (const row of rows) {
      this.ctx.storage.sql.exec('DELETE FROM hosted_pointers WHERE hostname=? AND workspace_id=?', row.hostname, row.workspace_id);
      this.ctx.storage.sql.exec('DELETE FROM hosted_ingress WHERE hostname=? AND workspace_id=?', row.hostname, row.workspace_id);
    }
  }

  getMcpGrant(connectionId: string): ProjectMcpGrant | null {
    const project = this.requireProject();
    const row = this.ctx.storage.sql.exec<ProjectMcpGrantRow>(
      'SELECT * FROM project_mcp_grants WHERE project_id=? AND connection_id=?',
      project.id,
      connectionId,
    ).toArray()[0];
    return row ? projectMcpGrant(row) : null;
  }

  listMcpGrants(): ProjectMcpGrant[] {
    const project = this.requireProject();
    return this.ctx.storage.sql.exec<ProjectMcpGrantRow>(
      'SELECT * FROM project_mcp_grants WHERE project_id=? ORDER BY connection_id',
      project.id,
    ).toArray().map(projectMcpGrant);
  }

  private ownMcpGrant(row: OwnMcpGrantRow): ProjectMcpGrant {
    const projectSpaceEnabled = row.project_space_enabled === 1, workspacesEnabled = row.workspaces_enabled === 1;
    return {
      projectId: this.requireProject().id, connectionId: row.connection_id, enabled: projectSpaceEnabled || workspacesEnabled, projectSpaceEnabled, workspacesEnabled,
      revision: row.revision, createdBy: row.principal_id, createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  /** What turns connections on here, for `principals`' own connections and the team's (`connectionGrant`). */
  connectionGrants(principals: readonly string[]): ConnectionGrants {
    return {
      project: this.listMcpGrants(),
      own: principals.flatMap((principalId) => this.ctx.storage.sql.exec<OwnMcpGrantRow>('SELECT * FROM own_mcp_grants WHERE principal_id=? ORDER BY connection_id', principalId).toArray().map((row) => this.ownMcpGrant(row))),
    };
  }

  /** Where `principalId` has their own connection on here. `expectedRevision`: of what decided before
   * (`connectionGrant`), 0 for nothing. No project event names it: whose plugins a person uses is theirs to know. */
  putOwnMcpGrant(input: { principalId: string; connectionId: string; projectSpaceEnabled: boolean; workspacesEnabled: boolean; expectedRevision: number }): ProjectMcpGrant {
    const current = connectionGrant(this.connectionGrants([input.principalId]), { id: input.connectionId, principalId: input.principalId, scope: 'personal' });
    const actual = current?.revision ?? 0;
    if (actual !== input.expectedRevision) throw new ProjectMcpGrantRevisionConflictError(input.connectionId, input.expectedRevision, actual);
    const now = new Date().toISOString();
    const [row] = this.ctx.storage.sql.exec<OwnMcpGrantRow>(
      `INSERT INTO own_mcp_grants(principal_id,connection_id,project_space_enabled,workspaces_enabled,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(principal_id,connection_id) DO UPDATE SET project_space_enabled=excluded.project_space_enabled, workspaces_enabled=excluded.workspaces_enabled, revision=excluded.revision, updated_at=excluded.updated_at
       RETURNING *`,
      input.principalId, input.connectionId, input.projectSpaceEnabled ? 1 : 0, input.workspacesEnabled ? 1 : 0, actual + 1, now, now,
    ).toArray();
    if (!row) throw new Error(`The grant for ${input.connectionId} was not saved`);
    return this.ownMcpGrant(row);
  }

  /** The grants as a machine reads them, which looks one up by its connection's id alone: each connection once, on where
   * the project or anyone has it on. The cloud decided for the connection itself before the call reached the machine. */
  machineMcpGrants(): ProjectMcpGrant[] {
    const byId = new Map(this.listMcpGrants().map((grant) => [grant.connectionId, { ...grant, projectSpaceEnabled: grant.enabled && grant.projectSpaceEnabled, workspacesEnabled: grant.enabled && grant.workspacesEnabled }]));
    for (const row of this.ctx.storage.sql.exec<OwnMcpGrantRow>('SELECT * FROM own_mcp_grants ORDER BY connection_id, principal_id').toArray()) {
      const own = this.ownMcpGrant(row), other = byId.get(own.connectionId);
      byId.set(own.connectionId, other === undefined ? own : { ...other, enabled: other.enabled || own.enabled, projectSpaceEnabled: other.projectSpaceEnabled || own.projectSpaceEnabled, workspacesEnabled: other.workspacesEnabled || own.workspacesEnabled });
    }
    return [...byId.values()];
  }

  putMcpGrant(input: {
    connectionId: string;
    enabled: boolean;
    projectSpaceEnabled: boolean;
    workspacesEnabled: boolean;
    expectedRevision: number;
    createdBy: string;
  }): ProjectMcpGrant {
    const project = this.requireProject();
    const current = this.getMcpGrant(input.connectionId);
    const actual = current?.revision ?? 0;
    if (actual !== input.expectedRevision) {
      throw new ProjectMcpGrantRevisionConflictError(input.connectionId, input.expectedRevision, actual);
    }
    const now = new Date().toISOString();
    const revision = actual + 1;
    this.ctx.storage.sql.exec(
      `INSERT INTO project_mcp_grants(project_id,connection_id,enabled,project_space_enabled,workspaces_enabled,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(project_id,connection_id) DO UPDATE SET
         enabled=excluded.enabled,
         project_space_enabled=excluded.project_space_enabled,
         workspaces_enabled=excluded.workspaces_enabled,
         revision=excluded.revision,
         updated_at=excluded.updated_at`,
      project.id,
      input.connectionId,
      input.enabled ? 1 : 0,
      input.projectSpaceEnabled ? 1 : 0,
      input.workspacesEnabled ? 1 : 0,
      revision,
      current?.createdBy ?? input.createdBy,
      current?.createdAt ?? now,
      now,
    );
    const grant = this.getMcpGrant(input.connectionId)!;
    this.appendEvent({
      scope: 'project',
      entity: 'mcp-grant',
      entityId: input.connectionId,
      revision,
      operation: current ? 'updated' : 'created',
      payload: { enabled: input.enabled, projectSpaceEnabled: input.projectSpaceEnabled, workspacesEnabled: input.workspacesEnabled },
    });
    return grant;
  }

  deleteMcpGrant(connectionId: string, expectedRevision: number): boolean {
    const current = this.getMcpGrant(connectionId);
    if (!current) throw new ProjectMcpGrantNotFoundError(connectionId);
    if (current.revision !== expectedRevision) {
      throw new ProjectMcpGrantRevisionConflictError(connectionId, expectedRevision, current.revision);
    }
    this.ctx.storage.sql.exec(
      'DELETE FROM project_mcp_grants WHERE project_id=? AND connection_id=? AND revision=?',
      current.projectId,
      connectionId,
      expectedRevision,
    );
    this.appendEvent({
      scope: 'project',
      entity: 'mcp-grant',
      entityId: connectionId,
      revision: current.revision + 1,
      operation: 'removed',
      payload: {},
    });
    return true;
  }

  /** The project's Environment revisions, newest first, and its current one: the saved revision with the highest
   * number. */
  environmentRevisions(): EnvironmentRevisionsView {
    const revisions = this.ctx.storage.sql.exec<EnvironmentRevisionRow>('SELECT * FROM environment_revisions ORDER BY n DESC').toArray().map(environmentRevisionOf);
    const state = this.ctx.storage.sql.exec<{ import_state: string; lifecycle_retired_at: number | null }>(`SELECT import_state,lifecycle_retired_at FROM ${ENVIRONMENT_REVISION_STATE} WHERE id=1`).one();
    return {
      current: revisions.find((revision) => revision.state === 'saved') ?? null, revisions,
      importState: EnvironmentImportStateSchema.parse(state.import_state), lifecycleRetiredAt: state.lifecycle_retired_at,
    };
  }

  environmentRevision(n: number): EnvironmentRevision | null {
    const row = this.ctx.storage.sql.exec<EnvironmentRevisionRow>('SELECT * FROM environment_revisions WHERE n=?', n).toArray()[0];
    return row ? environmentRevisionOf(row) : null;
  }

  /** Saves `snapshot` as the next revision, which becomes current, when the current revision is still `expected`. */
  saveEnvironmentRevision(input: { expected: number | null; snapshot: EnvironmentSnapshot; summary: string; by: string; via: string | null }): EnvironmentRevisionChange {
    const current = this.currentEnvironmentRevision(input.expected);
    if ('refused' in current) return current;
    const checked = checkedSnapshot(input.snapshot, current.revision);
    if ('refused' in checked) return checked;
    return { revision: this.insertSavedEnvironmentRevision({ snapshot: checked.snapshot, summary: input.summary, by: input.by, via: input.via, source: 'lead' }) };
  }

  /** Saves saved revision `n`'s snapshot as the next revision, when the current revision is still `expected`; every
   * revision stays in the history. */
  rollBackEnvironmentRevision(input: { n: number; expected: number | null; by: string; via: string | null }): EnvironmentRevisionChange {
    const current = this.currentEnvironmentRevision(input.expected);
    if ('refused' in current) return current;
    const target = this.environmentRevision(input.n);
    if (target?.state !== 'saved') return { refused: `Revision ${input.n} was never saved` };
    if (target.n === current.revision?.n) return { refused: `Revision ${input.n} is already current` };
    return { revision: this.insertSavedEnvironmentRevision({ snapshot: target.snapshot, summary: `Roll back to revision ${input.n}`, by: input.by, via: input.via, source: 'rollback' }) };
  }

  /** The current revision, when it is still `expected` (null: none saved yet). */
  private currentEnvironmentRevision(expected: number | null): { revision: EnvironmentRevision | null } | { refused: string } {
    const { current } = this.environmentRevisions();
    if ((current?.n ?? null) === expected) return { revision: current };
    return { refused: current === null ? 'No revision is saved yet: start from an empty Environment' : `Revision ${current.n} was saved since: start again from it` };
  }

  /** The first revision saved or approved retires the repository's lifecycle scripts unless the import's proposal is
   * still open (RETIRE_LIFECYCLE). */
  private insertSavedEnvironmentRevision(input: { snapshot: EnvironmentSnapshot; summary: string; by: string; via: string | null; source: 'lead' | 'rollback' }): EnvironmentRevision {
    const at = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const n = this.nextEnvironmentRevision();
      this.ctx.storage.sql.exec(
        "INSERT INTO environment_revisions(n,state,base_n,snapshot_json,summary,by_principal,via,at,source) VALUES(?,'saved',NULL,?,?,?,?,?,?)",
        n, JSON.stringify(input.snapshot), input.summary, input.by, input.via, at, input.source,
      );
      this.ctx.storage.sql.exec(RETIRE_LIFECYCLE, at);
      return this.environmentRevision(n)!;
    });
  }

  /** Proposes `snapshot` against the current revision, under the next number, and raises its Needs-you row. */
  async proposeEnvironmentRevision(input: { snapshot: EnvironmentSnapshot; summary: string; by: string; via: string | null }): Promise<EnvironmentRevisionChange> {
    const { current } = this.environmentRevisions();
    const checked = checkedSnapshot(input.snapshot, current);
    if ('refused' in checked) return checked;
    const revision = this.ctx.storage.transactionSync(() => {
      const n = this.nextEnvironmentRevision();
      this.ctx.storage.sql.exec(
        "INSERT INTO environment_revisions(n,state,base_n,snapshot_json,summary,by_principal,via,at,source) VALUES(?,'proposed',?,?,?,?,?,?,'member')",
        n, current?.n ?? null, JSON.stringify(checked.snapshot), input.summary, input.by, input.via, Date.now(),
      );
      return this.environmentRevision(n)!;
    });
    await this.proposalToNeedsYou({ raise: revision });
    return { revision };
  }

  /** Tells the vault's Needs you about proposal `n`: `raise` opens its row (who proposed it, against which revision,
   * the sections it changes), `resolve` closes it as `by`. The vault is called after the write; a failed call is only
   * logged, so it never fails the decision. */
  private async proposalToNeedsYou(change: { raise: EnvironmentRevision } | { resolve: number; by: string; resolution: string }): Promise<void> {
    const vault = accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID);
    try {
      const projectId = this.requireProject().id;
      if ('raise' in change) {
        const { n, baseN, summary, by, snapshot } = change.raise;
        const base = baseN === null ? undefined : this.environmentRevision(baseN)?.snapshot;
        await acrossRelease(() => vault.raiseEnvironmentProposal({ projectId, environment: { n, baseN, summary, by, sections: changedSections(base, snapshot) } }));
      } else await acrossRelease(() => vault.resolveAttention({ subjectKey: `environment:${projectId}:${change.resolve}`, by: change.by, resolution: change.resolution }));
    } catch (error) {
      console.error(JSON.stringify({ event: 'needs_you_report_failed', proposal: 'raise' in change ? change.raise.n : change.resolve, message: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** Approves proposal `n`: its change, re-applied to the current revision when one was saved after it was proposed,
   * becomes current. It keeps its number when that is above the current one, else takes the next. Deciding an
   * import's proposal ends the import. Its Needs-you row resolves. */
  async approveEnvironmentRevision(n: number, by: string): Promise<EnvironmentRevisionChange> {
    const proposal = this.environmentRevision(n);
    if (proposal?.state !== 'proposed') return { refused: `Revision ${n} is not an open proposal` };
    const { current } = this.environmentRevisions();
    let snapshot = proposal.snapshot;
    if (current !== null && proposalStale(proposal, current.n)) {
      const base = proposal.baseN === null ? EMPTY_ENVIRONMENT_SNAPSHOT : this.environmentRevision(proposal.baseN)?.snapshot;
      const rebased = base === undefined ? null : rebase(base, proposal.snapshot, current.snapshot);
      if (rebased === null) return { refused: `Revision ${current.n} changed the lines this proposal edits, so it no longer applies. Decline it and ask for it again against revision ${current.n}.` };
      snapshot = rebased;
    }
    const at = Date.now();
    const revision = this.ctx.storage.transactionSync(() => {
      const number = n > (current?.n ?? 0) ? n : this.nextEnvironmentRevision();
      this.ctx.storage.sql.exec(
        "UPDATE environment_revisions SET n=?,state='saved',snapshot_json=?,decided_by=?,decided_at=? WHERE n=?",
        number, JSON.stringify(snapshot), by, at, n,
      );
      if (proposal.source === 'import') this.ctx.storage.sql.exec(`UPDATE ${ENVIRONMENT_REVISION_STATE} SET import_state='done' WHERE id=1`);
      this.ctx.storage.sql.exec(RETIRE_LIFECYCLE, at);
      return this.environmentRevision(number)!;
    });
    await this.proposalToNeedsYou({ resolve: n, by, resolution: 'approved' });
    return { revision };
  }

  /** Declines proposal `n`, with the reason its proposer reads. Deciding an import's proposal ends the import. Its
   * Needs-you row resolves. */
  async declineEnvironmentRevision(n: number, by: string, reason: string): Promise<EnvironmentRevisionChange> {
    const proposal = this.environmentRevision(n);
    if (proposal?.state !== 'proposed') return { refused: `Revision ${n} is not an open proposal` };
    if (!reason.trim()) return { refused: 'Say why, so the proposer knows what to change' };
    const revision = this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE environment_revisions SET state='declined',decided_by=?,decided_at=?,decline_reason=? WHERE n=?", by, Date.now(), reason.trim(), n);
      if (proposal.source === 'import') this.ctx.storage.sql.exec(`UPDATE ${ENVIRONMENT_REVISION_STATE} SET import_state='done' WHERE id=1`);
      return this.environmentRevision(n)!;
    });
    await this.proposalToNeedsYou({ resolve: n, by, resolution: 'declined' });
    return { revision };
  }

  /** Proposes what an import read, and raises the proposal's Needs-you row. `once`, the automatic import, proposes only
   * while the import is pending. No import runs while an import's proposal is open. Reading nothing records
   * `nothing-found` and proposes nothing (`proposed: null`, as does `once` after the first); a proposal records
   * `proposed`, and deciding it records `done`. */
  async proposeEnvironmentImport(input: { read: EnvironmentImportRead; once: boolean; by: string; via: string | null }): Promise<EnvironmentRevisionChange | { proposed: null }> {
    const { read } = input;
    const change = this.ctx.storage.transactionSync((): EnvironmentRevisionChange | { proposed: null } => {
      const { import_state: state } = this.ctx.storage.sql.exec<{ import_state: string }>(`SELECT import_state FROM ${ENVIRONMENT_REVISION_STATE} WHERE id=1`).one();
      if (input.once && state !== 'pending') return { proposed: null };
      const open = this.ctx.storage.sql.exec<{ n: number }>("SELECT n FROM environment_revisions WHERE state='proposed' AND source='import'").toArray()[0];
      if (open) return { refused: `Approve or decline the import’s proposal, revision ${open.n}, first` };
      const at = Date.now();
      if (read.kind === 'nothing') {
        this.ctx.storage.sql.exec(`UPDATE ${ENVIRONMENT_REVISION_STATE} SET import_state='nothing-found',imported_commit=?,imported_at=? WHERE id=1`, read.commit, at);
        return { proposed: null };
      }
      const { current } = this.environmentRevisions();
      const checked = checkedSnapshot(read.snapshot, current);
      if ('refused' in checked) return checked;
      const n = this.nextEnvironmentRevision();
      this.ctx.storage.sql.exec(
        "INSERT INTO environment_revisions(n,state,base_n,snapshot_json,summary,by_principal,via,at,source,import_json) VALUES(?,'proposed',?,?,?,?,?,?,'import',?)",
        n, current?.n ?? null, JSON.stringify(checked.snapshot), read.summary, input.by, input.via, at, JSON.stringify(read.imported),
      );
      this.ctx.storage.sql.exec(`UPDATE ${ENVIRONMENT_REVISION_STATE} SET import_state='proposed',imported_commit=?,imported_at=? WHERE id=1`, read.imported.commit, at);
      return { revision: this.environmentRevision(n)! };
    });
    if ('revision' in change) await this.proposalToNeedsYou({ raise: change.revision });
    return change;
  }

  private nextEnvironmentRevision(): number {
    return this.ctx.storage.sql.exec<{ n: number }>('SELECT COALESCE(MAX(n),0)+1 AS n FROM environment_revisions').one().n;
  }

  appendEvent(input: Omit<ProjectEvent, 'offset' | 'createdAt' | 'eventId'> & { eventId?: string }): Response {
    const eventId = input.eventId ?? crypto.randomUUID();
    const existing = this.ctx.storage.sql.exec<{ offset: number }>('SELECT offset FROM project_events WHERE event_id=?', eventId).toArray()[0];
    if (existing) return Response.json(this.readEventRecords(existing.offset - 1, 1)[0]!);
    const response = this.commit(input.entity, input.entityId, () => {
    const offset = this.ctx.storage.sql.exec<{ offset: number }>(
      `INSERT INTO project_events(event_id,scope,entity,entity_id,revision,operation,payload_json,created_at)
       VALUES(?,?,?,?,?,?,?,?) RETURNING offset`,
      eventId,
      input.scope,
      input.entity,
      input.entityId,
      input.revision,
      input.operation,
      JSON.stringify(input.payload),
      new Date().toISOString(),
    ).one().offset;
    return Response.json(this.readEventRecords(offset - 1, 1)[0]!);
    });
    return response;
  }

  /** Several events in one call, each written as `appendEvent` writes it. */
  appendEvents(inputs: Array<Omit<ProjectEvent, 'offset' | 'createdAt' | 'eventId'> & { eventId?: string }>): number {
    for (const input of inputs) this.appendEvent(input);
    return inputs.length;
  }

  /** One page after `afterOffset`; callers continue from the last returned offset. */
  listEvents(afterOffset: number): Response {
    return Response.json(this.readEventRecords(afterOffset, PROJECT_EVENT_PAGE));
  }

  private readEventRecords(afterOffset: number, limit: number): ProjectEvent[] {
    return this.ctx.storage.sql.exec<ProjectEventRow>(
      'SELECT * FROM project_events WHERE offset>? ORDER BY offset LIMIT ?',
      afterOffset, limit,
    ).toArray().map(projectEventRecord);
  }

  private requireProject(): CloudProjectSummary {
    const project = this.getProject();
    if (!project) throw new Error('Project is not configured');
    return project;
  }
}

/** Most project events one list call reads. */
const PROJECT_EVENT_PAGE = 500;
/** Entities the cloud app writes to `project_events`; every other entity is legacy machine history. */
const CURRENT_EVENT_ENTITIES = ['goal', 'workflow', 'rubric', 'journal', 'change-guide', 'review-thread', 'agent-incident', 'artifact', 'mcp-grant'];
/** How long a background operation that ended stays in the views (the base branch row's "Switched from … just now"). */
const RECENT_OPERATION_MS = 10 * 60_000;
/** How long one alarm keeps starting background operations; Cloudflare stops an alarm after 15 minutes. */
const OPERATION_SLICE_MS = 10 * 60_000;
/** Maximum workspace operations running concurrently inside one project alarm slice. */
export const MAX_CONCURRENT_WORKSPACE_OPERATIONS = 3;

/** Pure scheduler for `ProjectAuthorityDO.alarm()` (verified in `specs/project-operation-pool.qnt`):
 * - Runs up to `maxConcurrent` workspace operations concurrently across distinct workspaces.
 * - Project-wide operations (`workspaceId === null`) act as strict FIFO barriers: they run solo and
 *   no later operation may leapfrog a queued project-wide operation.
 * - Operations on the same workspace or between a workspace and its stack/source parent/child stay serialized. */
export function selectRunnableOperations(
  pending: readonly CloudProjectOperation[],
  inFlight: ReadonlyMap<string, CloudProjectOperation>,
  attempted: ReadonlySet<string>,
  workspaceParents: ReadonlyMap<string, string | null>,
  maxConcurrent = MAX_CONCURRENT_WORKSPACE_OPERATIONS,
): CloudProjectOperation[] {
  if ([...inFlight.values()].some(op => op.workspaceId === null)) return [];
  const blockedWorkspaces = new Set<string>();
  for (const op of inFlight.values()) {
    if (op.workspaceId !== null) blockedWorkspaces.add(op.workspaceId);
  }
  const childrenByParent = new Map<string, Set<string>>();
  for (const [ws, parent] of workspaceParents) {
    if (parent === null) continue;
    let children = childrenByParent.get(parent);
    if (!children) { children = new Set(); childrenByParent.set(parent, children); }
    children.add(ws);
  }
  const picked: CloudProjectOperation[] = [];
  for (const op of pending) {
    if (inFlight.has(op.id) || attempted.has(op.id)) continue;
    if (op.workspaceId === null) {
      if (inFlight.size === 0 && picked.length === 0) return [op];
      break;
    }
    const ws = op.workspaceId;
    const parent = workspaceParents.get(ws) ?? null;
    const children = childrenByParent.get(ws);
    const conflicts =
      blockedWorkspaces.has(ws)
      || (parent !== null && blockedWorkspaces.has(parent))
      || (children !== undefined && [...children].some(child => blockedWorkspaces.has(child)));
    // Mark `ws` blocked whether picked or deferred so no later op on `ws` or stacked on `ws` jumps ahead of it.
    blockedWorkspaces.add(ws);
    if (conflicts) continue;
    if (inFlight.size + picked.length >= maxConcurrent) break;
    picked.push(op);
    if (inFlight.size + picked.length >= maxConcurrent) break;
  }
  return picked;
}
function projectEventRecord(row: ProjectEventRow): ProjectEvent {
  return {
    offset: row.offset,
    eventId: row.event_id,
    scope: row.scope,
    entity: row.entity,
    entityId: row.entity_id,
    revision: row.revision,
    operation: row.operation,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}
