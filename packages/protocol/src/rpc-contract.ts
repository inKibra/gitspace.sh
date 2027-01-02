import { defineErrors, rpc, type InputOf } from 'result-rpc'; import { base64String, uriString, wire } from './json-wire.js';
import {
  RuntimeSnapshotInputSchema, RuntimeSnapshotSchema, RuntimeSubmitInputSchema,
  RuntimeCancelInputSchema, RuntimeAnswerInputSchema, RuntimeWatchInputSchema,
  RuntimeWatchEventsSchema, RuntimeActionResultSchema,
} from '@gitspace/protocol-runtime';
import { COMMENT_NOTE_MAX, CommentAnchorSchema, type CommentAnchor } from '@gitspace/protocol-runtime/comments';
import { WORKSPACE_STATES } from '@gitspace/protocol-runtime/workspace-board';
import { RuntimeSessionInputSchema, RuntimeSessionResultSchema, AgentDefinitionDiagnosticSchema } from '@gitspace/protocol-runtime/session-controls';
import { RuntimeAttachmentReadyResultSchema, RuntimeCacheAttachmentRequestInputSchema, RuntimeAttachmentDetachRequestInputSchema } from '@gitspace/protocol-runtime/attachment-controls';
import { RuntimeDraftSaveInputSchema, WorkspaceDraftSaveResultSchema } from '@gitspace/protocol-runtime/draft';
import { RuntimeServiceInputSchema, RuntimeServiceResultSchema } from '@gitspace/protocol-runtime/services';
import { RuntimeSyncRequestInputSchema, RuntimeSyncRequestResultSchema, WorkspaceContextHandoffSchema } from '@gitspace/protocol-runtime/tool-arguments';
import { EnvironmentFailureSchema, LifecycleRunSchema, LifecycleStateSchema, MachineProfileDecisionInputSchema, MachineProfilesViewSchema, MachineProfileSaveSchema, ProfileProposalInputSchema, ServiceTokenGrantSchema, ServiceTokensViewSchema, type EnvironmentFailure, type LifecycleRun, type LifecycleState } from '@gitspace/protocol-environment';
import {
  AgentHealthStateSchema, AgentLifecycleStateSchema, AgentSessionRenderStateSchema, SessionActivitySchema,
  type AgentHealthState, type AgentLifecycleState, type AgentSessionRenderState, type SessionActivity,
} from '@gitspace/protocol-agent';
import { AgentFailureSchema, AgentIncidentChangeSchema, type AgentFailure, type AgentIncidentChange } from '@gitspace/protocol-agent';
import { SpaceAuthorityRecordSchema, StackMoveSchema, StackRestackSchema, WorkspaceFailureSchema, WorkspaceRelationsSchema, WorkspacePhaseSchema, WorkspaceStatusSummarySchema, type SpaceAuthorityRecord, type StackMove, type StackRestack, type WaitingItem, type WorkspaceFailure, type WorkspaceRelations, type WorkspacePhase, type WorkspaceStatusSummary } from '@gitspace/protocol-workspace';
import { z } from 'zod';
import { SponsorDecisionInputSchema, SponsorRequestViewSchema } from './bots.js';
import { WAIT_CALL_SECONDS, WAIT_MAX_SECONDS, WaitUntilSchema, type WaitUntil } from './board-watch.js';
import type { DeviceScope } from './device-grant.js';
import { CloudImageChoiceCodec, CloudImageSelectionCodec, CloudImageStateCodec } from './cloud-image.js';
import { StreamCursorCodec, streamCodec } from './stream-codec.js';
import { TranscriptChunkCodec, TranscriptPageCodec, TranscriptContentPageCodec, TranscriptPageRequestFields, TranscriptContentRequestFields } from './transcript.js';
import { DRIVE_FILE_MAX_BYTES } from './artifact-storage.js';
import { AUDIT_GROUPS } from './audit.js';
import { EnvironmentRevisionSchema, EnvironmentRevisionsViewSchema, EnvironmentSnapshotSchema } from './environment-revisions.js';
import { CreateServiceShareResultSchema, ServiceShareModeSchema, ServiceSharesViewSchema } from './service-access.js';
import {
  MAIL_DIRECTIONS, MAIL_FOLDERS, MAIL_SCOPES, MailAddressCodec, MailBlockedEntryCodec, MailConfigViewCodec,
  MailContactRuleCodec, MailMessageDetailCodec, MailMessageSummaryCodec, mailRpcErrors,
} from './mail-contract.js';
import {
  AnswerScriptAskInputSchema, ApprovedScriptDetailSchema, ApprovedScriptViewSchema, ApproveScriptInputSchema, AskAboutScriptInputSchema, DeclineScriptInputSchema, EditScriptInputSchema,
  ForwardScriptInputSchema, OpenedScriptFileSchema, OpenScriptFileInputSchema, RequestScriptChangesInputSchema, RevokeScriptInputSchema, ScriptApproverSchema, ScriptApproversInputSchema,
  ScriptAsksSchema, ScriptReviewInputSchema, ScriptReviewSchema, ScriptStandingSchema,
} from './approved-scripts.js';
import {
  AUTOMATION_AUTHOR_EVENTS,
  AUTOMATION_MODES,
  AutomationAuthorsCodec,
  AutomationDraftCodec,
  AutomationExceptionCodec,
  AutomationGitHubCodec,
  AutomationLinkViewCodec,
  AutomationProjectSummaryCodec,
  AutomationRecordedEventCodec,
  AutomationRunViewCodec,
  AutomationSettingsCodec,
  AutomationSubjectRefCodec,
  AutomationTestCodec,
  AutomationViewCodec,
  automationErrors,
} from './automations-contract.js';
import {
  CodemodeChannelViewCodec,
  CodemodeJsonCodec,
  CodemodeStepReceiptCodec,
  SpaceApiDraftCodec,
  SpaceApiDryRunRequestCodec,
  SpaceApiDryRunResponseCodec,
  SpaceApiOidcTokenGrantCodec,
  SpaceApiViewCodec,
} from './codemode-unit.js';
import { WorkspaceDataViewCodec } from './workspace-data.js';
import { AppActCodec } from './app-acts.js';
import { CHATTER_KINDS, CHATTER_LEVELS, ChatterDigestCodec, ChatterFileActionCodec, ChatterHearingsCodec, ChatterPageCodec, ChatterPostCodec, ChatterProjectMuteLineCodec, ChatterTopicActionCodec, ChatterTopicCodec, ChatterTopicLineCodec, ChatterVolumeLineCodec, ChatterVolumesCodec, chatterErrors } from './chatter-contract.js';
import {
  AppendJournalEntryInputCodec,
  AppendRubricJudgmentInputCodec,
  AttachRequirementEvidenceInputCodec,
  ChangeGuideViewCodec,
  ChangeGuideRevisionSummaryCodec,
  EndJournalPhaseInputCodec,
  InspectorOverviewCodec,
  InspectorIdentityCodec,
  InspectorProjectCodec,
  InspectorWorkspaceCodec,
  JournalEntryViewCodec,
  MarkGuideSectionReadInputCodec,
  MoveChangeGuideSectionInputCodec,
  PutChangeGuideInputCodec,
  PutChangeGuideSectionInputCodec,
  PutGoalInputCodec,
  PutRubricInputCodec,
  PutWorkflowInputCodec,
  RemoveChangeGuideSectionInputCodec,
  RepositoryDiffViewCodec,
  RepositoryFileViewCodec,
  RepositoryStatusEntryCodec,
  RepositoryTreeEntryCodec,
  ReviewThreadViewCodec,
  RubricViewCodec,
  SetRequirementAcceptanceInputCodec,
  StartJournalPhaseInputCodec,
  WaiveWorkflowGateInputCodec,
  WorkflowViewCodec,
  GoalRecordViewCodec,
} from './inspector-contract.js';
import { LibrarySkillCodec, SkillListScopeCodec, SkillPlaceCodec, SkillSwitchesCodec, SkillUpdateCodec, SkillViewCodec } from './skills-contract.js';
import { AiServicesCodec, InferenceStateCodec, InferenceCreateInputCodec, InferenceUpdateInputCodec, InferenceDeleteInputCodec, InferenceAssignInputCodec, SpeechClipCodec, SpeechClipInputCodec } from './inference.js';
import {
  assistantInferenceInputSchema, modelProvidersSchema, personModelInputSchema, personModelsSchema, profileCreateInputSchema, profileDefaultInputSchema,
  profileProjectInputSchema, profileSaveInputSchema, roleChangeInputSchema, roleChangeSchema, teamInferenceSchema,
} from './inference-profiles.js';
import { CreditsViewSchema } from './credits.js';
import { GhostAskResultSchema } from '@gitspace/protocol-runtime';
import {
  getSyncedTraceInputSchema,
  listSyncedTracesInputSchema,
  syncedTraceRecordSchema,
  syncedTraceSummarySchema,
  traceBootstrapInputSchema,
  traceBootstrapOutputSchema,
} from './trace-sync.js';
import {
  ComposioPluginAuthorizationViewCodec,
  ComposioPluginCatalogViewCodec,
  ComposioPluginToolViewCodec,
  ComposioSetupViewCodec,
  ComposioToolGroupsCodec,
  ComposioToolPolicyCodec,
  DiscoveredMcpToolViewCodec,
  McpConnectionDraftCodec,
  McpConnectionScopeCodec,
  McpConnectionViewCodec,
  ProjectMcpGrantViewCodec,
} from './mcp-contract.js';
import { MachineDiscardConfirmationCodec, MachineDiscardRequiredCodec } from './machine-discard.js';
import { BROWSER_SITE_LEVELS } from '@gitspace/protocol-environment/browser-site-level';
import { OwnSitesChangeCodec, OwnSitesCodec, ProjectSitesCodec, SITE_ANSWERS } from './browser-sites.js';
import { TestPeopleChangeCodec, TestPeopleCodec } from './test-people.js';
import { FirstStepsChangeCodec, FirstStepsCodec } from './first-steps.js';
import { JoiningChangeCodec, JoiningCodec, NewcomerCodec, OnboardingCodec, PlanChangeCodec } from './onboarding.js';
import { SquareChangeCodec, SquareCodec } from './square.js';
import { GitHubAppManifestFormCodec, GitHubAppOwnerCodec, GitHubPersonCodec, GitHubProjectAccessCodec, GitHubRemoteReachCodec, GitHubRepositoryReachCodec, GitHubStateCodec } from './github.js';
import { ChangedRepositoryCodec, CutOffFields, GitHubJoinerCodec, JoinPreviewCodec, JoinRequestCodec, JoinStateCodec, LeftBehindCodec, RepositoryChangePreviewCodec, RoleSourceCodec, TeamNewsCodec, WaitingRepositoryChangeCodec } from './people-contract.js';
import { ChatEntryCodec, ChatEventCodec, ChatHitCodec, ChatPageCodec, ChatPlaceCodec } from './assistant-chat.js';
import { WorkspaceFoundCodec } from './workspace-search.js';
import { NEED_PARTS, SettingsNeedCodec } from './needs-you.js';
import { SlackAssistantModelSetCodec, SlackAssistantViewSetCodec, SlackChannelSetCodec, SlackCredentialsCodec, SlackLinkOfferCodec, SlackLinksCodec, SlackStateCodec } from './slack.js';

export const rpcErrors = defineErrors('gitspace', {
  machineDiscardRequired: { data: MachineDiscardRequiredCodec, httpStatus: 409 },
  projectNotFound: {
    data: wire.object({ projectId: wire.string }),
    httpStatus: 404,
  },
  workspaceNotFound: {
    data: wire.object({ workspaceId: wire.string }),
    httpStatus: 404,
  },
  workspacePossessed: {
    data: wire.object({ workspaceId: wire.string, holderId: wire.string, generation: wire.number }),
    httpStatus: 409,
  },
  workspaceUnpossessed: {
    data: wire.object({ workspaceId: wire.string }),
    httpStatus: 409,
  },
  sessionNotFound: {
    data: wire.object({ sessionId: wire.string }),
    httpStatus: 404,
  },
  terminalNotFound: {
    data: wire.object({ spaceId: wire.string, name: wire.string }),
    httpStatus: 404,
  },
  sessionBusy: {
    data: wire.object({ sessionId: wire.string }),
    httpStatus: 409,
  },
  operationFailed: {
    data: wire.object({ operation: wire.string, message: wire.string }),
    httpStatus: 500,
  },
  environmentFailure: {
    data: wire.serializable((value): value is EnvironmentFailure => EnvironmentFailureSchema.safeParse(value).success, { id: 'gitspace/environment-failure/v1', jsonSchema: EnvironmentFailureSchema }),
    httpStatus: 409,
  },
  agentFailure: {
    data: wire.serializable((value): value is AgentFailure => AgentFailureSchema.safeParse(value).success, { id: 'gitspace/agent-failure/v1', jsonSchema: AgentFailureSchema }),
    httpStatus: 409,
  },
  workspaceFailure: {
    data: wire.serializable((value): value is WorkspaceFailure => WorkspaceFailureSchema.safeParse(value).success, { id: 'gitspace/workspace-failure/v1', jsonSchema: WorkspaceFailureSchema }),
    httpStatus: 409,
  },
  settingsConflict: {
    data: wire.object({ resource: wire.enum(['user-settings', 'runtime-config', 'inference-profile', 'inference-assignment', 'agent-preferences']), expected: wire.number, actual: wire.number }),
    httpStatus: 409,
  },
  spaceGenerationConflict: {
    data: wire.object({ spaceId: wire.string, expected: wire.number, actual: wire.number }),
    httpStatus: 409,
  },
  inspectorConflict: {
    data: wire.object({ resource: wire.string, expected: wire.number, actual: wire.number }),
    httpStatus: 409,
  },
  inspectorState: {
    data: wire.object({ resource: wire.string, message: wire.string }),
    httpStatus: 409,
  },
  skillConflict: {
    data: wire.object({ skillId: wire.string, expected: wire.number, actual: wire.number }),
    httpStatus: 409,
  },
  skillInvalid: {
    data: wire.object({ field: wire.string, message: wire.string }),
    httpStatus: 400,
  },
  mcpRevisionConflict: {
    data: wire.object({ resource: wire.string, expected: wire.number, actual: wire.number }),
    httpStatus: 409,
  },
  mcpNotFound: {
    data: wire.object({ resource: wire.enum(['connection', 'grant']), id: wire.string }),
    httpStatus: 404,
  },
  /** A grant turned on for a server pinned to a machine that is offline, without `confirmOffline`: its tools stay
   * listed but no call runs until the machine is back. Also a test of a server on a machine that is offline, which
   * starts nothing. `reason`: "Unavailable: <machine> is offline". */
  mcpHostOffline: {
    data: wire.object({ connectionId: wire.string, machineId: wire.string, reason: wire.string }),
    httpStatus: 409,
  },
  mcpInvalid: {
    data: wire.object({ field: wire.string, message: wire.string }),
    httpStatus: 400,
  },
  /** A wait's handle names none of the caller's waits: it was cancelled, its answer was read, or it lapsed. */
  waitNotFound: {
    data: wire.object({ handle: wire.string }),
    httpStatus: 404,
  },
  waitRefused: {
    data: wire.object({ message: wire.string }),
    httpStatus: 409,
  },
});

export const ProjectViewCodec = wire.object({
  id: wire.string,
  name: wire.string,
  baseBranch: wire.string,
  connected: wire.boolean,
});
const RewriteCountsWire = { added: wire.nullable(wire.number), replaced: wire.nullable(wire.number), onlyInGitSpace: wire.nullable(wire.number) };
/** The base branch against an origin that rewrites it (`baseRewriteSchema`): whether the project follows rewrites, the
 * divergence last found (null once the copy holds origin's head again), the last reset with the ref keeping the head it
 * replaced, and a confirmed reset a machine copy may still make. */
const BaseRewriteCodec = wire.object({
  follow: wire.boolean,
  autoUpdate: wire.optional(wire.boolean),
  diverged: wire.nullable(wire.object({ ...RewriteCountsWire, branch: wire.string, copy: wire.string, origin: wire.string, source: wire.enum(['push', 'check', 'update', 'machine']), seenAt: wire.string })),
  lastReset: wire.nullable(wire.object({ ...RewriteCountsWire, branch: wire.string, from: wire.string, to: wire.string, kept: wire.string, kind: wire.enum(['confirmed', 'follow', 'restore']), at: wire.string })),
  grant: wire.nullable(wire.object({ branch: wire.string, expected: wire.string, expiresAt: wire.string })),
  version: wire.number,
});
export const ProjectLifecycleViewCodec = wire.object({
  id: wire.string,
  name: wire.string,
  lifecycle: wire.enum(['cloud-only', 'provisioning', 'active', 'archiving', 'archived', 'restoring', 'failed', 'deleting']),
  repositoryReference: wire.nullable(wire.string),
  baseBranch: wire.string,
  role: wire.nullable(wire.literal('gitspace-source')),
  source: wire.nullable(wire.object({ release: wire.nullable(wire.string), branch: wire.nullable(wire.string), commit: wire.nullable(wire.string) })),
  revision: wire.number,
  /** The base branch on the origin (`head` null: absent there); null until first checked. */
  remote: wire.nullable(wire.object({ head: wire.nullable(wire.string), checkedAt: wire.string, behind: wire.boolean, copyFrom: wire.optional(wire.string), held: wire.optional(wire.literal(true)) })),
  /** The base branch against an origin that rewrites it; absent while nothing was recorded, and from older servers. */
  rewrite: wire.optional(BaseRewriteCodec),
  /** The project's repositories (`projectRepositories`); absent from older servers. */
  repositories: wire.optional(wire.array(wire.object({ id: wire.string, url: wire.nullable(wire.string), path: wire.string, baseBranch: wire.string }))),
  archivedAt: wire.nullable(wire.date),
  updatedAt: wire.date,
});

const ProjectOperationStateCodec = wire.enum(['queued', 'claimed', 'running', 'blocked', 'failed', 'succeeded', 'canceled']);
export const StackRestackCodec = wire.serializable((value): value is StackRestack => StackRestackSchema.safeParse(value).success, { id: 'gitspace/stack-restack/v1', jsonSchema: StackRestackSchema });
export const StackMoveCodec = wire.serializable((value): value is StackMove => StackMoveSchema.safeParse(value).success, { id: 'gitspace/stack-move/v1', jsonSchema: StackMoveSchema });
/** A recorded project or workspace operation: it runs in the background, and each step says where it stands. */
export const ProjectOperationViewCodec = wire.object({
  id: wire.string,
  projectId: wire.string,
  workspaceId: wire.nullable(wire.string),
  kind: wire.string,
  state: ProjectOperationStateCodec,
  steps: wire.array(wire.object({ id: wire.string, label: wire.string, state: ProjectOperationStateCodec, message: wire.nullable(wire.string), updatedAt: wire.date })),
  error: wire.nullable(wire.string),
  /** What it changes, as people read it (`feat/x → develop`), or null. */
  summary: wire.nullable(wire.string),
  /** What it changed in the stacks (an archive and its Undo), or null. */
  restack: wire.nullable(StackRestackCodec),
  /** What an archive or a deletion leaves on computers because it is in no commit, and where, as people read it, or null. */
  stays: wire.nullable(wire.string),
  revision: wire.number,
  createdAt: wire.date,
  updatedAt: wire.date,
});


export const WorkspaceStatusCodec = wire.serializable((value): value is WorkspaceStatusSummary => WorkspaceStatusSummarySchema.safeParse(value).success, { id: 'gitspace/workspace-status/v2', jsonSchema: WorkspaceStatusSummarySchema });
export const BaseSpaceViewCodec = wire.object({
  id: wire.string,
  projectId: wire.string,
  kind: wire.literal('base'),
  name: wire.string,
  branch: wire.string,
  closedAt: wire.nullable(wire.date),
  status: WorkspaceStatusCodec,
});
export const SessionActivityCodec = wire.serializable((value): value is SessionActivity => SessionActivitySchema.safeParse(value).success, { id: 'gitspace/agent-activity/v1', jsonSchema: SessionActivitySchema });

export const WorkspaceRelationsCodec = wire.serializable((value): value is WorkspaceRelations => WorkspaceRelationsSchema.safeParse(value).success, { id: 'gitspace/workspace-relations/v1', jsonSchema: WorkspaceRelationsSchema });
export const WorkspacePhaseCodec = wire.serializable((value): value is WorkspacePhase => WorkspacePhaseSchema.safeParse(value).success, { id: 'gitspace/workspace-phase/v1', jsonSchema: WorkspacePhaseSchema });
/** `expected`, when given, is what the writer last read: a write over relations that changed since is refused (Undo
 * takes back only its own change). */
const workspaceRelationsRequestSchema = WorkspaceRelationsSchema.extend({ workspaceId: z.string(), expected: WorkspaceRelationsSchema.optional() });
export const StackFindingCodec = wire.object({
  code: wire.string,
  message: wire.string,
  workspaceId: wire.nullable(wire.string),
});
/** One repository's position in a stacked workspace against the same repository in its parent. */
export const StackRepositoryPositionCodec = wire.object({
  /** The repository's mount in the workspace. */
  path: wire.string,
  /** The parent's branch in this repository; null when the parent has no checkpoint of it. */
  parentBranch: wire.nullable(wire.string),
  /** The project base's head in this repository: the base workspace's checkpoint; null when the cloud holds none. */
  baseTip: wire.nullable(wire.string),
  mergeBase: wire.nullable(wire.string),
  parentAhead: wire.number,
  parentMerged: wire.enum(['merged', 'not-merged', 'unknown']),
  baseRewritten: wire.boolean,
  /** Why cloud history can't compare this repository; the position fields are then empty. */
  unavailable: wire.nullable(wire.string),
});
/** Git position of a stacked workspace relative to its `stackedOn` parent, computed from the workspaces' cloud history.
 * The top-level position is the first repository's. */
export const StackStatusCodec = wire.object({
  parentId: wire.nullable(wire.string),
  parentBranch: wire.nullable(wire.string),
  baseBranch: wire.string,
  mergeBase: wire.nullable(wire.string),
  parentAhead: wire.number,
  parentMerged: wire.enum(['merged', 'not-merged', 'unknown']),
  /** The parent's history no longer holds the commits this branch was built on (it was rewritten); for a workspace on
   * the base branch itself, the base branch was reset (`baseReset`). */
  baseRewritten: wire.boolean,
  /** A workspace on the base branch whose start (`sourceCommit`) left it when the base branch was reset to origin's
   * rewritten history, while its own branch still holds that commit: `git rebase --onto <head> <sourceCommit>` moves its
   * commits onto the base's new `head`. Absent or null otherwise. */
  baseReset: wire.optional(wire.nullable(wire.object({ sourceCommit: wire.string, head: wire.string }))),
  /** Information for the workspace's agent: what the parent has that this branch lacks and the optional command; null
   * while this branch holds everything its parent has. A note about a repository other than the first names its mount. */
  instruction: wire.nullable(wire.string),
  /** Every repository's position, keyed by `repoId`; absent for a workspace with one repository. */
  repositories: wire.optional(wire.record(StackRepositoryPositionCodec)),
});
export type StackStatus = InputOf<typeof StackStatusCodec>;
/** A workspace's relations as the project view reads them: its open waits-on and the open workspaces waiting on it
 * (planning labels, which never block anything), what is wrong with its relations, and, when stacked, its branch's
 * position against its parent, or, on the base branch, the reset that took its start away (null when neither applies
 * or when cloud history can't tell). */
export const WorkspaceStackCodec = wire.object({
  waitsOn: wire.array(wire.string),
  blocks: wire.array(wire.string),
  findings: wire.array(StackFindingCodec),
  position: wire.nullable(StackStatusCodec),
});
export const WorkspaceViewCodec = wire.object({
  id: wire.string,
  projectId: wire.string,
  projectName: wire.string,
  name: wire.string,
  branch: wire.string,
  rootPath: wire.string,
  phase: WorkspacePhaseCodec,
  closedAt: wire.nullable(wire.date),
  status: WorkspaceStatusCodec,
  relations: WorkspaceRelationsCodec,
  stack: WorkspaceStackCodec,
});

export const SpaceLifecycleViewCodec = wire.object({
  id: wire.string,
  projectId: wire.string,
  kind: wire.enum(['base', 'worktree']),
  state: wire.enum(['active', 'closed', 'archived']),
  machineId: wire.nullable(wire.string),
  generation: wire.number,
});
const MachineResourceBytesCodec = wire.object({
  totalBytes: wire.number,
  usedBytes: wire.number,
  availableBytes: wire.number,
  percent: wire.number,
});
export const MachineTelemetryCodec = wire.object({
  measuredAt: wire.string,
  cpu: wire.object({ load1m: wire.number, cores: wire.number, percent: wire.number }),
  memory: MachineResourceBytesCodec,
  disk: MachineResourceBytesCodec,
  loadHistory: wire.optional(wire.array(wire.number)),
});
export const FleetMachineViewCodec = wire.object({
  id: wire.string,
  label: wire.string,
  state: wire.enum(['provisioning', 'online', 'sleeping', 'offline', 'resuming', 'deleting', 'error']),
  rpcEndpoint: wire.nullable(wire.string),
  kind: wire.enum(['physical', 'sandbox']),
  notes: wire.string,
  provider: wire.enum(['physical', 'cloudflare-sandbox']),
  desiredState: wire.enum(['online', 'offline', 'removed']),
  lifecycleRevision: wire.number,
  operationId: wire.nullable(wire.string),
  error: wire.nullable(wire.string),
  /** Agents may attach this machine to a workspace on their own; absent means allowed. */
  agentsMayAttach: wire.optional(wire.boolean),
  /** The principal whose machine this is (TEAMS-DESIGN §7, P5): it joins a workspace only while they hold it and uses
   * their SSH key. Absent means the team's. */
  owner: wire.optional(wire.string),
  /** Live in-memory host CPU, memory, and disk telemetry reported by the connected machine; absent when offline or unreported. */
  telemetry: wire.optional(MachineTelemetryCodec),
});
export const FleetMachineEventCodec = wire.union([
  wire.object({ type: wire.literal('ready') }),
  wire.object({
    type: wire.enum(['upsert', 'remove']),
    machineId: wire.string,
    machine: wire.nullable(FleetMachineViewCodec),
  }),
]);
export const UserSettingsViewCodec = wire.object({
  version: wire.literal(1),
  revision: wire.number,
  onboardingComplete: wire.boolean,
  profile: wire.object({ displayName: wire.string, handle: wire.nullable(wire.string) }),
  git: wire.object({ authorName: wire.string, authorEmail: wire.string }),
  defaults: wire.object({ machineId: wire.nullable(wire.string), enterAction: wire.enum(['queue', 'steer']), appearance: wire.enum(['system', 'light', 'dark']) }),
  updatedAt: wire.string,
  updatedBy: wire.string,
});
export const RuntimeConfigDocumentCodec = wire.object({
  generation: wire.number,
  content: wire.string,
  checksum: wire.string,
  updatedAt: wire.string,
  updatedBy: wire.string,
});
export const RuntimeSettingSchemaItemCodec = wire.object({
  path: wire.string,
  tab: wire.string,
  label: wire.string,
  description: wire.nullable(wire.string),
  kind: wire.enum(['boolean', 'enum', 'number', 'string', 'array', 'record', 'other']),
  valueJson: wire.string,
  defaultJson: wire.optional(wire.string),
  options: wire.array(wire.string),
  credential: wire.boolean,
});
export const SettingsSyncStateCodec = wire.object({
  status: wire.enum(['connecting', 'synced', 'offline', 'conflict', 'error']),
  message: wire.nullable(wire.string),
});
const gitIdentityViewShape = { generation: wire.number, publicKey: wire.string, fingerprint: wire.string, updatedAt: wire.string, updatedBy: wire.string };
/** An SSH identity GitSpace keeps for Git: the one a person's own machines use (`settings.git.get`). */
export const GitIdentityViewCodec = wire.object(gitIdentityViewShape);
/** The team machines' SSH identity as `settings.state` sends it: `publicKey` null for whoever doesn't manage team
 * machines, who see its fingerprint only. */
export const TeamGitIdentityViewCodec = wire.object({ ...gitIdentityViewShape, publicKey: wire.nullable(wire.string) });
export const SettingsChangedEventCodec = wire.object({
  userRevision: wire.number,
  runtimeGeneration: wire.number,
  sync: SettingsSyncStateCodec,
});
export const ProjectSecretMetadataCodec = wire.object({
  projectId: wire.string,
  name: wire.string,
  revision: wire.number,
  updatedAt: wire.string,
  updatedBy: wire.string,
});
export const AccountSecretMetadataCodec = wire.object({
  name: wire.string, revision: wire.number, updatedAt: wire.string, updatedBy: wire.string,
  grants: wire.array(wire.object({ projectId: wire.string, projectSpaceEnabled: wire.boolean, workspacesEnabled: wire.boolean })),
});
export type AccountSecretMetadata = InputOf<typeof AccountSecretMetadataCodec>;
/** A secret's rule (`@gitspace/protocol/secret-rules` `SecretRule`); the cloud checks it with `SecretRuleSchema`. */
export const SecretRuleCodec = wire.object({
  accountRoles: wire.array(wire.enum(['owner', 'admin', 'member'])),
  projectRoles: wire.array(wire.object({
    projectId: wire.string,
    roles: wire.array(wire.string),
    applies: wire.optional(wire.object({ base: wire.boolean, workspaces: wire.boolean })),
  })),
  whileHolding: wire.boolean,
  delivery: wire.union([
    wire.object({ kind: wire.literal('scripts') }),
    wire.object({ kind: wire.literal('shell'), minutes: wire.number, longer: wire.optional(wire.number) }),
    wire.object({ kind: wire.literal('autofill'), origins: wire.array(wire.string) }),
    wire.object({ kind: wire.literal('sponsor') }),
  ]),
  shellForbidden: wire.boolean,
});
/** A secret's rule as stored, or today's behaviour (`legacyRule`) while none is (`stored` false). `revision`: 0 until
 * the first set. */
export const SecretRuleViewCodec = wire.object({ rule: SecretRuleCodec, stored: wire.boolean, revision: wire.number });
export type SecretRuleView = InputOf<typeof SecretRuleViewCodec>;
export const ListedProjectSecretCodec = wire.object({
  projectId: wire.string, name: wire.string, revision: wire.number, updatedAt: wire.string, updatedBy: wire.string, rule: SecretRuleViewCodec,
});
export type ListedProjectSecret = InputOf<typeof ListedProjectSecretCodec>;
export const ListedAccountSecretCodec = wire.object({
  name: wire.string, revision: wire.number, updatedAt: wire.string, updatedBy: wire.string,
  grants: wire.array(wire.object({ projectId: wire.string, projectSpaceEnabled: wire.boolean, workspacesEnabled: wire.boolean })),
  rule: SecretRuleViewCodec,
});
export type ListedAccountSecret = InputOf<typeof ListedAccountSecretCodec>;
/** The secret a rule is on: a team secret by name, or a project's. */
const SecretRuleTargetFields = { scope: wire.enum(['team', 'project']), projectId: wire.optional(wire.string), name: wire.string };
/** `source`: the team's (`account`), the project's, or the viewer's own value the project asks for (`personal`). */
export const EffectiveSecretMetadataCodec = wire.object({
  projectId: wire.string, name: wire.string, revision: wire.number, updatedAt: wire.string, updatedBy: wire.string,
  source: wire.enum(['account', 'project', 'personal']),
});
export type EffectiveSecretMetadata = InputOf<typeof EffectiveSecretMetadataCodec>;
/** A value a project asks each holder for (`secrets.asks.*`): its name, what it is, how many people set theirs, and the
 * project's rule for it, which bounds each holder's value. */
export const SecretAskCodec = wire.object({
  projectId: wire.string, name: wire.string, description: wire.string, updatedAt: wire.string, updatedBy: wire.string, filled: wire.number,
  rule: SecretRuleCodec,
});
export type SecretAsk = InputOf<typeof SecretAskCodec>;
/** One value a project asks the caller for (`secrets.personal.*`): the ask, their value's metadata (null until they set
 * it), the project's rule that bounds it (`bound`), and their narrowing of it (null: the project's rule applies). */
export const PersonalSecretCodec = wire.object({
  projectId: wire.string, name: wire.string, description: wire.string,
  value: wire.nullable(wire.object({ revision: wire.number, updatedAt: wire.string })),
  bound: SecretRuleCodec,
  narrowed: wire.nullable(SecretRuleCodec),
});
export type PersonalSecret = InputOf<typeof PersonalSecretCodec>;
const NamedPrincipalCodec = wire.object({ principalId: wire.string, name: wire.string });
/** How one person stands with a value their project asks for: `set`; `waiting`, not yet; `told`, they said they have
 * none and nobody answered; `answered`, they were told where to get one; `excused`, they were told they need none. */
export const SecretAskStateCodec = wire.enum(['set', 'waiting', 'told', 'answered', 'excused']);
/** The people a project's ask waits for: whoever its rule lets use it there, bots left out. `note` is what they said,
 * `answer` what they were told. Never a value. `askedBy`: who asks; null once they no longer manage the project's
 * secrets, when its Leads answer. */
export const SecretAskPeopleCodec = wire.object({
  name: wire.string, askedBy: wire.nullable(NamedPrincipalCodec),
  people: wire.array(wire.object({ principalId: wire.string, name: wire.string, state: SecretAskStateCodec, note: wire.string, answer: wire.string })),
});
export type SecretAskPeople = InputOf<typeof SecretAskPeopleCodec>;
/** Someone who said they have no value to give for an ask, waiting for the caller's answer. */
export const SecretAskToldCodec = wire.object({
  projectId: wire.string, name: wire.string, description: wire.string, person: NamedPrincipalCodec, note: wire.string, at: wire.string,
});
export type SecretAskTold = InputOf<typeof SecretAskToldCodec>;
/** What a project asks the caller, beside `PersonalSecretCodec`: `wanted` is whether it asks them (its rule lets them
 * use it and nobody excused them), `askedBy` who does (null: the project's Leads), and `told` what they said when they
 * have none, with the answer once there is one. */
export const PersonalSecretAskedCodec = wire.object({
  projectId: wire.string, name: wire.string, wanted: wire.boolean, askedBy: wire.nullable(NamedPrincipalCodec),
  told: wire.nullable(wire.object({ note: wire.string, at: wire.string, answer: wire.nullable(wire.object({ text: wire.string, by: wire.string })) })),
});
export type PersonalSecretAsked = InputOf<typeof PersonalSecretAskedCodec>;
/** Something the caller sees that gets a secret: an approved script (`owner`: whose own it is, null for the team's or a
 * project's; `ranAt`: its last run in the caller's projects), an MCP connection whose settings name it, an automation
 * whose webhook it signs, or a project's repository setup. `projectId`: whose it is, null for the team's or a person's. */
export const SecretUseViewCodec = wire.object({
  kind: wire.enum(['script', 'plugin', 'automation', 'environment']), id: wire.string, name: wire.string,
  projectId: wire.nullable(wire.string), owner: wire.nullable(NamedPrincipalCodec), ranAt: wire.nullable(wire.string),
});
export type SecretUseView = InputOf<typeof SecretUseViewCodec>;
/** What uses one secret: a team's (`projectId` null), a project's, or a value the project asks each person for. */
export const SecretUsesCodec = wire.object({ scope: wire.enum(['team', 'project', 'ask']), projectId: wire.nullable(wire.string), name: wire.string, uses: wire.array(SecretUseViewCodec) });
export type SecretUses = InputOf<typeof SecretUsesCodec>;
/** One of a bot's own secrets (`secrets.bot.*`, TEAMS-DESIGN §10): its name, what it unlocks, its value's metadata
 * (never the value) and its rule. */
export const BotSecretCodec = wire.object({
  name: wire.string, description: wire.string, revision: wire.number, updatedAt: wire.string, updatedBy: wire.string,
  rule: SecretRuleCodec,
});
export type BotSecret = InputOf<typeof BotSecretCodec>;
/** A secret somebody unlocked in the workspace's project (TEAMS-DESIGN §12): whose unlock it is (`principalId`, and their
 * name), the secret (its name and whose it is), and when it began and ends. `notHere`: why their commands in this
 * workspace don't get it, null when they do. `off`: who else's words are in their turn running here, which goes on
 * without it; null when none are. `scope` is `script` for a login the approved script `script` unlocked, `name` the login's. */
export const OpenSecretShellCodec = wire.object({
  id: wire.string, principalId: wire.string, person: wire.string, name: wire.string, scope: wire.enum(['team', 'project', 'personal', 'script']), openedAt: wire.string, expiresAt: wire.string,
  script: wire.nullable(wire.string), notHere: wire.nullable(wire.string), off: wire.nullable(wire.string),
});
export type OpenSecretShell = InputOf<typeof OpenSecretShellCodec>;
/** A secret whose rule lets the viewer unlock it, asked in the workspace, for at most `minutes`. */
export const SecretShellOfferCodec = wire.object({ name: wire.string, scope: wire.enum(['team', 'project', 'personal']), minutes: wire.number });
export type SecretShellOffer = InputOf<typeof SecretShellOfferCodec>;
/** A value the workspace's project asks the viewer for, and whether they set theirs. */
export const AskedSecretStateCodec = wire.object({ name: wire.string, description: wire.string, filled: wire.boolean });
export type AskedSecretState = InputOf<typeof AskedSecretStateCodec>;
export const ConfigurationValuesViewCodec = wire.object({ global: wire.record(wire.string), project: wire.record(wire.string) });
export type ConfigurationValuesView = InputOf<typeof ConfigurationValuesViewCodec>;

export const EnvironmentExecutionViewCodec = wire.object({
  id: wire.string,
  kind: wire.enum(['check', 'script', 'ingress']),
  label: wire.string,
  command: wire.string,
  hash: wire.string,
  content: wire.string,
  approval: wire.nullable(wire.enum(['project', 'workspace'])),
  phase: wire.nullable(wire.enum(['cloud/provision', 'machine/prepare', 'workspace/materialize', 'workspace/dematerialize', 'cloud/destroy'])),
  fileName: wire.nullable(wire.string),
  interactive: wire.optional(wire.boolean),
});
export const LifecycleRunCodec = wire.serializable((value): value is LifecycleRun => LifecycleRunSchema.safeParse(value).success, { id: 'gitspace/environment-run/v2', jsonSchema: LifecycleRunSchema });
export const LifecycleStateCodec = wire.serializable((value): value is LifecycleState => LifecycleStateSchema.safeParse(value).success, { id: 'gitspace/environment-state/v2', jsonSchema: LifecycleStateSchema });
export const WorkspaceEnvironmentViewCodec = wire.object({
  spaceId: wire.string,
  projectId: wire.string,
  bundleJson: wire.string,
  selectedProfile: wire.string,
  effective: wire.object({
    name: wire.string,
    checks: wire.array(wire.string),
    secrets: wire.array(wire.string),
    values: wire.array(wire.string),
    notes: wire.array(wire.string),
  }),
  configuredSecrets: wire.array(wire.string),
  shells: wire.array(OpenSecretShellCodec),
  shellOffers: wire.array(SecretShellOfferCodec),
  secretMetadata: wire.array(EffectiveSecretMetadataCodec),
  askedSecrets: wire.array(AskedSecretStateCodec),
  values: wire.object({
    global: wire.record(wire.string),
    project: wire.record(wire.string),
    workspace: wire.record(wire.string),
    effective: wire.record(wire.string),
  }),
  executions: wire.array(EnvironmentExecutionViewCodec),
  /** The project's current saved Environment revision, which declares the browser origins; null while it has none and
   * the committed `.gitspace/bundle.json` declares them. */
  browserOriginsRevision: wire.nullable(wire.number),
  /** The project's Environment replaced the repository's lifecycle scripts for this workspace: only checks and
   * machine/prepare from its machine profiles run. False while the workspace holds resources cloud/provision recorded. */
  lifecycleRetired: wire.boolean,
  /** What the workspace's agents may open in a Chrome: what its project allows, and the workspace's own exceptions. */
  browserSites: wire.array(wire.object({ pattern: wire.string, state: wire.literal('approved'), hash: wire.string, level: wire.enum(['read', 'interact', 'full']) })),
  runs: wire.array(LifecycleRunCodec),
  lifecycle: LifecycleStateCodec,
});
export type WorkspaceEnvironmentView = InputOf<typeof WorkspaceEnvironmentViewCodec>;
export const EnvironmentExecutionResultCodec = wire.object({
  id: wire.string,
  hash: wire.string,
  exitCode: wire.number,
  stdout: wire.string,
  stderr: wire.string,
});

export const AgentRenderStateCodec = wire.serializable((value): value is AgentSessionRenderState => AgentSessionRenderStateSchema.safeParse(value).success, { id: 'gitspace/agent-render-state/v1', jsonSchema: AgentSessionRenderStateSchema });

export const SessionViewCodec = wire.object({
  projectId: wire.string,
  id: wire.string,
  workspaceId: wire.nullable(wire.string),
  scope: wire.enum(['project', 'workspace']),
  ompSessionId: wire.string,
  state: wire.serializable((value): value is AgentLifecycleState => AgentLifecycleStateSchema.safeParse(value).success, { id: 'gitspace/agent-lifecycle/v1', jsonSchema: AgentLifecycleStateSchema }),
  controlsAvailable: wire.boolean,
  lastEventOffset: wire.number,
  resumePending: wire.boolean,
  createdAt: wire.date,
  activity: SessionActivityCodec,
  renderState: AgentRenderStateCodec,
  health: wire.serializable(
    (value): value is AgentHealthState => AgentHealthStateSchema.safeParse(value).success,
    // Strict custom schemas need a new identity when their accepted shape changes.
    { id: 'gitspace/agent-health/v2', jsonSchema: AgentHealthStateSchema },
  ),
  updatedAt: wire.date,
});

const SessionRoleCodec = wire.object({
  id: wire.string,
  label: wire.string,
  provider: wire.string,
  model: wire.string,
  thinking: wire.nullable(wire.string),
  current: wire.boolean,
});
const SessionTodoTaskCodec = wire.object({
  content: wire.string,
  status: wire.enum(['pending', 'in_progress', 'completed', 'abandoned', 'blocked']),
  blocker: wire.nullable(wire.string),
});
const SessionTodoPhaseCodec = wire.object({ name: wire.string, tasks: wire.array(SessionTodoTaskCodec) });
const PendingAskQuestionCodec = wire.object({
  id: wire.string,
  question: wire.string,
  header: wire.nullable(wire.string),
  options: wire.array(wire.object({
    label: wire.string,
    description: wire.nullable(wire.string),
    preview: wire.nullable(wire.string),
  })),
  multi: wire.boolean,
  recommended: wire.nullable(wire.number),
  /** False: only an option answers it. */
  written: wire.boolean,
});
const PendingAskAnswerCodec = wire.object({
  id: wire.string,
  selectedOptions: wire.array(wire.string),
  customInput: wire.nullable(wire.string),
});
export type PendingAskAnswer = InputOf<typeof PendingAskAnswerCodec>;
export const SessionControlViewCodec = wire.object({
  sessionId: wire.string,
  inference: wire.optional(wire.object({ profileId: wire.string, profileName: wire.string, profileRevision: wire.number, assignmentRevision: wire.number })),
  role: wire.nullable(wire.string),
  roleLabel: wire.nullable(wire.string),
  roles: wire.array(SessionRoleCodec),
  provider: wire.nullable(wire.string),
  models: wire.array(wire.object({ provider: wire.string, id: wire.string, name: wire.string, contextWindow: wire.nullable(wire.number) })),
  model: wire.nullable(wire.string),
  thinking: wire.nullable(wire.string),
  fastMode: wire.boolean,
  planMode: wire.boolean,
  context: wire.nullable(wire.object({ tokens: wire.number, contextWindow: wire.number, percent: wire.number })),
  cost: wire.number,
  todos: wire.array(SessionTodoPhaseCodec),
  queue: wire.object({ steering: wire.array(wire.string), followUp: wire.array(wire.string) }),
  /** `ask-tool` questions (kind ask: an agent's block ask, or an older conversation's ask call) render inline where they were asked; `gitspace` questions (plan approval) have no transcript call to attach to.
   * `links` name resources the reviewer should open before answering, such as the proposed plan artifact. */
  pendingAsk: wire.nullable(wire.object({
    id: wire.string,
    source: wire.enum(['ask-tool', 'gitspace']),
    links: wire.array(wire.object({ label: wire.string, uri: wire.string })),
    questions: wire.array(PendingAskQuestionCodec),
  })),
  goal: wire.nullable(wire.object({
    id: wire.string,
    status: wire.enum(['active', 'paused', 'budget-limited', 'complete', 'dropped']),
    objective: wire.string,
    tokenBudget: wire.nullable(wire.number),
    tokensUsed: wire.number,
    timeUsedSeconds: wire.number,
  })),
  history: wire.array(wire.object({ entryId: wire.string, text: wire.string })),
  historyAnchorId: wire.nullable(wire.string),
  /** Same agent status as the space view's `mainAgent`; `activity.active` is false once the turn has ended. */
  activity: SessionActivityCodec,
  renderState: AgentRenderStateCodec,
});
export type SessionControlView = InputOf<typeof SessionControlViewCodec>;

export const ArtifactViewCodec = wire.object({
  url: wire.string,
  path: wire.string,
  hash: wire.string,
  size: wire.number,
  mediaType: wire.nullable(wire.string),
  scope: wire.enum(['base', 'workspace']),
  workspaceId: wire.nullable(wire.string),
  /** When the path last received its current bytes; null for files written before 2026-11-02. */
  writtenAt: wire.nullable(wire.string),
});
export const WorkspaceTerminalViewCodec = wire.object({
  spaceId: wire.string,
  name: wire.string,
  id: wire.string,
  kind: wire.enum(['user', 'agent', 'lifecycle', 'service']),
  state: wire.enum(['starting', 'running', 'ready', 'restarting', 'stopping', 'exited', 'failed']),
  machineId: wire.string,
  owner: wire.nullable(wire.string),
  command: wire.string,
  cwd: wire.string,
  createdAt: wire.date,
  exitCode: wire.nullable(wire.number),
  protected: wire.optional(wire.boolean),
});
export const WorkspaceTerminalOutputCodec = wire.object({
  spaceId: wire.string,
  name: wire.string,
  state: wire.enum(['starting', 'running', 'ready', 'restarting', 'stopping', 'exited', 'failed']),
  cursor: wire.number,
  data: wire.string,
});

/** Read-only source of a closed space's transcript: the cloud checkpoint, served without opening the space. */
export const SpaceViewCodec = wire.object({
  project: ProjectViewCodec,
  workspaces: wire.array(WorkspaceViewCodec),
  baseSpace: BaseSpaceViewCodec,
  /** Why statuses are unknown in this view (their read failed), or null. Workspaces and relations are still current. */
  statusError: wire.nullable(wire.string),
  /** The project's operations still to show: running or queued, failed and not dismissed, or finished moments ago. */
  operations: wire.array(ProjectOperationViewCodec),
});
export type SpaceView = InputOf<typeof SpaceViewCodec>;


/** Verified caller for the request; absent only inside tests that bypass the signed handler. */
export interface GitSpaceRpcCaller {
  deviceId: string;
  kind: 'browser' | 'client';
  label: string;
  scope: DeviceScope;
  capabilities: readonly string[];
}
export interface GitSpaceRpcContext { caller?: GitSpaceRpcCaller }
export const gitspaceRpc = rpc.context<GitSpaceRpcContext>();

function runtimeWire<S extends z.ZodType>(schema: S, id: string) {
  return wire.serializable((value): value is z.output<S> => schema.safeParse(value).success, { id, jsonSchema: schema });
}

export const runtimeSnapshotContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeSnapshotInputSchema, 'gitspace/runtime-snapshot-input/v1'))
  .output(runtimeWire(RuntimeSnapshotSchema, 'gitspace/runtime-snapshot/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const runtimeSubmitContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeSubmitInputSchema, 'gitspace/runtime-submit/v1'))
  .output(runtimeWire(RuntimeActionResultSchema, 'gitspace/runtime-action-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const runtimeCancelContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeCancelInputSchema, 'gitspace/runtime-cancel/v1'))
  .output(runtimeWire(RuntimeActionResultSchema, 'gitspace/runtime-action-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const runtimeAnswerContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeAnswerInputSchema, 'gitspace/runtime-answer/v1'))
  .output(runtimeWire(RuntimeActionResultSchema, 'gitspace/runtime-action-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const runtimeBrowserTrustContract = gitspaceRpc.procedure()
  .input(wire.object({}))
  .output(wire.object({ accountId: wire.string, algorithm: wire.literal('Ed25519'), publicKey: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** The runtime events newer than `after`, bounded; a browser refetches when the live socket notices a `runtime` change. */
export const runtimeWatchContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeWatchInputSchema, 'gitspace/runtime-watch/v1'))
  .output(runtimeWire(RuntimeWatchEventsSchema, 'gitspace/runtime-watch-events/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();

export const runtimeSessionContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeSessionInputSchema, 'gitspace/runtime-session-input/v1'))
  .output(runtimeWire(RuntimeSessionResultSchema, 'gitspace/runtime-session-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const runtimeServicesContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeServiceInputSchema, 'gitspace/runtime-services-input/v1'))
  .output(runtimeWire(RuntimeServiceResultSchema, 'gitspace/runtime-services-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** A person's sync action on one machine (send now, list unsent changes) or one conflict choice. */
export const runtimeSyncContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeSyncRequestInputSchema, 'gitspace/runtime-sync-input/v1'))
  .output(runtimeWire(RuntimeSyncRequestResultSchema, 'gitspace/runtime-sync-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const runtimeCacheAttachmentRequestContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeCacheAttachmentRequestInputSchema, 'gitspace/runtime-cache-attachment-request/v1'))
  .output(runtimeWire(RuntimeAttachmentReadyResultSchema, 'gitspace/runtime-attachment-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const runtimeAttachmentDetachRequestContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeAttachmentDetachRequestInputSchema, 'gitspace/runtime-attachment-detach-request/v1'))
  .output(runtimeWire(RuntimeAttachmentReadyResultSchema, 'gitspace/runtime-attachment-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const runtimeDraftContract = gitspaceRpc.procedure()
  .input(runtimeWire(RuntimeDraftSaveInputSchema, 'gitspace/runtime-draft-save/v1'))
  .output(runtimeWire(WorkspaceDraftSaveResultSchema, 'gitspace/runtime-draft-result/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

export const spaceViewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, workspaceId: wire.nullable(wire.string) }))
  .output(SpaceViewCodec).errors({ WorkspaceFailure: rpcErrors.workspaceFailure, ProjectNotFound: rpcErrors.projectNotFound, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed }).query();



/** Each lifecycle change below is checked at once and then runs in the background: the reply is its queued operation,
 * which `project.operation` reads and the space view lists while it runs, fails or has just finished. */
export const archiveWorkspaceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, spaceId: wire.string, expectedGeneration: wire.number }))
  .output(ProjectOperationViewCodec).errors({ WorkspaceFailure: rpcErrors.workspaceFailure, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed }).mutation();

/** `undoArchive`, an archive operation of this workspace: the restore is that archive's Undo. It queues behind the
 * archive when that still runs, and once the workspace is back puts back each stack move the archive made that nobody
 * changed since; its operation's `restack` says what it put back and what it left. */
export const restoreWorkspaceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.number, undoArchive: wire.optional(wire.string) }))
  .output(ProjectOperationViewCodec).errors({ WorkspaceFailure: rpcErrors.workspaceFailure, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed }).mutation();

export const listProjectsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ lifecycle: wire.enum(['all', 'active', 'archived']) }))
  .output(wire.array(ProjectLifecycleViewCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

export const createProjectContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    name: wire.string,
    baseBranch: wire.nullable(wire.string),
    repositoryUrl: wire.nullable(wire.string),
    /** The project's other repositories, each in its own folder of every workspace beside the first; each must be one
     * GitSpace Cloud reads itself (public, or covered by the GitHub App). Set only at creation. */
    extraRepositoryUrls: wire.optional(wire.array(wire.string)),
  }))
  .output(wire.object({ project: ProjectLifecycleViewCodec, operation: ProjectOperationViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const ensureGitSpaceProjectContract = gitspaceRpc.procedure()
  .input(wire.object({ sourceBranch: wire.optional(wire.string), sourceCommit: wire.optional(wire.string) }))
  .output(ProjectLifecycleViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

export const archiveProjectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, expectedRevision: wire.number }))
  .output(ProjectOperationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const restoreProjectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, expectedRevision: wire.number }))
  .output(ProjectOperationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const setProjectBaseBranchContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, expectedRevision: wire.number, baseBranch: wire.string }))
  .output(ProjectOperationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Point the project at another repository address (a fork, a moved repository); workspaces keep their branches. Made by
 * somebody who is no Owner or Admin, it waits for one where the repository belongs to a GitHub organization whose members
 * can join, or GitHub does not say whose it is: refused then, saying so, and kept as `project.repositoryChange`. */
export const setProjectRepositoryContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, expectedRevision: wire.number, repositoryUrl: wire.string }))
  .output(ProjectLifecycleViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** The change of the project's repository that waits for an Owner or Admin, or that one declined; `deciders`: who may
 * decide, by name. `decides`: whether the caller may, whose own change is made at once. */
export const projectRepositoryChangeContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(wire.object({ change: wire.nullable(WaitingRepositoryChangeCodec), deciders: wire.array(wire.string), decides: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();
/** Takes back the change that waits, or puts away the one that was declined. */
export const withdrawRepositoryChangeContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, changeId: wire.string }))
  .output(wire.object({}))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** What the project's large files that no commit holds take in the cloud, and what they may take together. */
export const projectUncommittedFilesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(wire.object({ bytes: wire.number, maxBytes: wire.number }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

const OriginCheckIntervalWireCodec = wire.enum(['daily', 'every-6-hours', 'hourly', 'manual']);
/** Check the origin: how often GitSpace reads the project's origin on its own (daily unless the project chooses). */
export const projectOriginCheckContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(wire.object({ interval: OriginCheckIntervalWireCodec }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();
export const setProjectOriginCheckContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, interval: OriginCheckIntervalWireCodec }))
  .output(wire.object({ interval: OriginCheckIntervalWireCodec }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Follow rewrites of the base branch: when on, Check origin, Update base, a machine copy and a push to the origin reset
 * the project's copy of its base branch to an origin that rewrote it, each reset keeping the head it replaced under
 * `refs/gitspace/replaced/<branch>/<epoch-ms>`. Off by default. Returns the setting now in force. */
export const setProjectFollowRewritesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, follow: wire.boolean }))
  .output(wire.object({ follow: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Auto-update the base branch: when on, pushes to the origin's base branch and scheduled origin checks queue Update
 * base automatically; if an auto-update fails, the project agent is prompted to repair it or explain what went wrong.
 * Off by default. Returns the setting now in force. */
export const setProjectAutoUpdateBaseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, enabled: wire.boolean }))
  .output(wire.object({ enabled: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** One branch on a project's origin and the commit it names, as a machine read it (`project.remote.branches`). */
const OriginBranchCodec = wire.object({ branch: wire.string, commit: wire.string });

/** Read the project's base branch and its workspaces' branches on the origin now, as a push webhook would report them.
 * With `branches`, a machine already read those branches on the origin (`project.remote.branches` with the `branches`
 * `github.projectAccess` names, for an origin only that machine reads): the cloud reads no origin and records the
 * project's branches from them, one missing as absent. */
export const refreshProjectRemoteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, branches: wire.optional(wire.array(OriginBranchCodec)) }))
  .output(wire.object({}))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Read the named `branches` of the project's origin through the named machine, with that machine's git identity (the
 * account SSH key): those the origin holds and the commit each names, one the origin lacks left out. The account
 * forwards it to that machine only. */
export const projectOriginBranchesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, machineId: wire.string, branches: wire.array(wire.string) }))
  .output(wire.array(OriginBranchCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** A project's copy of its base branch as a machine left it (`project.seedOperation` once it moved or was current): the
 * commit it held before (`previous`, null when it had none) and the origin's tip it holds now (`commit`, equal to
 * `previous` when it was already current). */
const ProjectCopyCodec = wire.object({ baseBranch: wire.string, previous: wire.nullable(wire.string), commit: wire.string });

/**
 * A machine's copy of a project's base branch (`project.seed`), running in the background on that machine.
 * `state`: `running`; `moved` (the copy moved from `previous`, null on a first copy, to `commit`); `current` (it was
 * already at the origin's tip, `previous` equal to `commit`); `reset` (the copy at `previous`, which origin's tip
 * `commit` does not build on, was reset to `commit`, a confirmed reset or a project following rewrites; `kept` names the
 * ref keeping `previous`); `diverged` (the copy is at `previous`, which origin's tip `commit` does not build on, so it
 * was not moved); `failed` (`error` says why, ending with git's own words when git
 * failed). `phase` is the step a running copy is on: `reading-origin`, `checking-cache` (the machine's cache of the
 * origin), `filling-cache` (from a checkout of the project on that machine), `fetching` (from the origin), `publishing`
 * (into GitSpace) or `updating-base`; null once it ended. `progress` is git's latest progress line; `received` counts
 * what the origin sent. `fresh` says why the machine's cache of the origin started over (null when it continued it or
 * had none yet); `filledFrom` names the checkout it filled an empty cache from. `then` is what the machine does after a
 * copy that moved, was reset or was current: `updateBase` asks the account for Update base with that copy
 * (`project.updateBase` with `copied`) itself, so the update finishes with no page or session left waiting; a copy that
 * diverged is reported to the account, which shows it on the project page. `updatedBase` is how that went
 * (`done`: queued, its operation named in `message`; `failed`: `message` says why), null until then. While it runs,
 * `previous` is what the project's copy held when read (null until read, and when it holds no such branch) and `commit`
 * the origin's tip once fetched; `progress` names the step it is on, publishing's included. Times are ISO 8601.
 */
const ProjectCopyOperationCodec = wire.object({
  operationId: wire.string,
  projectId: wire.string,
  state: wire.enum(['running', 'moved', 'current', 'reset', 'diverged', 'failed']),
  phase: wire.nullable(wire.enum(['reading-origin', 'checking-cache', 'filling-cache', 'fetching', 'publishing', 'updating-base'])),
  progress: wire.nullable(wire.string),
  received: wire.object({ objects: wire.number, bytes: wire.number }),
  fresh: wire.nullable(wire.string),
  filledFrom: wire.nullable(wire.string),
  baseBranch: wire.nullable(wire.string),
  previous: wire.nullable(wire.string),
  commit: wire.nullable(wire.string),
  error: wire.nullable(wire.string),
  then: wire.nullable(wire.enum(['updateBase'])),
  updatedBase: wire.nullable(wire.object({ state: wire.enum(['done', 'failed']), message: wire.string })),
  /** The ref keeping the head a reset replaced; null otherwise. Absent from older machines. */
  kept: wire.optional(wire.nullable(wire.string)),
  startedAt: wire.string,
  updatedAt: wire.string,
});
export type ProjectCopyOperation = InputOf<typeof ProjectCopyOperationCodec>;

/** Bring the project's copy of its base branch, and its clean idle base workspace, up to the origin's base branch. With
 * `copied`, a machine already brought the copy to the origin's tip (`project.seed`, for an origin only that machine
 * reads): the cloud reads no origin, records `copied.commit` as the origin's head and moves the base workspace. */
export const updateProjectBaseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, copied: wire.optional(ProjectCopyCodec) }))
  .output(ProjectOperationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Reset the project's copy of its base branch, which origin rewrote, to origin's head (`to: 'origin'`), or restore the
 * head the last reset replaced (`to: 'previous'`). Confirmed with the person's passkey. `expected` is the copy's head
 * the person saw: a copy that moved since is refused, naming its head now. Every reset first keeps the head it replaces
 * under `refs/gitspace/replaced/<branch>/<epoch-ms>`, and a clean idle base checkout follows; a project notice names the
 * counts and the kept ref. Returns the queued operation; for an origin only a machine reads, `operation` is null and
 * `machine` is the confirmed reset that machine's copy makes (`project.seed` with `then: 'updateBase'` and
 * `reset: { expected }`) until `expiresAt`. */
export const resetProjectBaseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, to: wire.enum(['origin', 'previous']), expected: wire.string }))
  .output(wire.object({ operation: wire.nullable(ProjectOperationViewCodec), machine: wire.nullable(wire.object({ expected: wire.string, expiresAt: wire.string })) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Start copying the project's base branch from its origin into the project's repository through the named machine,
 * with that machine's git identity (the account SSH key), or fast-forwarding the copy already there to the origin's tip.
 * A copy at any other commit is reset to the origin's tip when the project follows rewrites, or with `reset` when a
 * confirmed reset (`project.resetBase`) still allows it from `reset.expected`, the copy's head; otherwise it is refused
 * and reported to the account as diverged. Returns at once with the copy, which runs on that machine until it ends;
 * one already running for the project is returned instead of starting another (it takes on `then`). With
 * `then: 'updateBase'` the machine runs Update base itself once the copy moved, was reset or was current.
 * `project.seedOperation` follows it.
 * The account forwards it to that machine only; the cloud lets any of the account's machines write the project's
 * repository while it waits, empty, for a copy (its import was refused), and otherwise only a machine attached to the
 * project's base workspace. */
export const projectSeedContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, machineId: wire.string, then: wire.optional(wire.enum(['updateBase'])), reset: wire.optional(wire.object({ expected: wire.string })) }))
  .output(ProjectCopyOperationCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** A copy `project.seed` started on the named machine, as it stands. */
export const projectSeedOperationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, machineId: wire.string, operationId: wire.string }))
  .output(ProjectCopyOperationCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

export const deleteProjectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, expectedRevision: wire.number }))
  .output(ProjectOperationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** One of the project's operations, to follow it. */
export const projectOperationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, operationId: wire.string }))
  .output(ProjectOperationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();
/** Runs a failed operation again from its first step, as a new operation with the same request. */
export const retryProjectOperationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, operationId: wire.string }))
  .output(ProjectOperationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Stops showing a failed or finished operation. */
export const dismissProjectOperationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, operationId: wire.string }))
  .output(wire.object({}))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const createWorkspaceContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    projectId: wire.string,
    name: wire.string,
    branch: wire.string,
    phase: wire.optional(WorkspacePhaseCodec),
    sourceKind: wire.enum(['base', 'branch', 'workspace', 'pull-request', 'tag', 'commit']),
    sourceRef: wire.string,
    /** Extra dependencies beyond the implicit one on a `workspace` source. */
    dependsOn: wire.optional(wire.array(wire.string)),
    /** The project repositories it checks out, by id, fixed at creation; every project repository when omitted. */
    repositories: wire.optional(wire.array(wire.string)),
    /** Conversation context to inherit when `sourceKind` is `workspace` (from that workspace) or `base` (from the project agent): none (default), clone, or select. */
    context: wire.optional(runtimeWire(WorkspaceContextHandoffSchema, 'gitspace/workspace-context-handoff/v1')),
    /** Optional initial prompt submitted right after creation (and context clone/select, if any). */
    prompt: wire.optional(wire.string),
    /** Bypass the 1-PR-per-workspace duplicate guard only when intentionally spinning up a second workspace for an already-linked PR. */
    forceDuplicate: wire.optional(wire.boolean),
  }))
  .output(wire.object({ workspace: WorkspaceViewCodec, operation: ProjectOperationViewCodec }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Resumes a failed or interrupted creation at its first incomplete step, then starts the canonical agent. */
export const retryCreateWorkspaceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(wire.object({ workspace: WorkspaceViewCodec, operation: ProjectOperationViewCodec }))
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const deleteWorkspaceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(ProjectOperationViewCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const listMachinesContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(FleetMachineViewCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const getUserSettingsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(UserSettingsViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

export const updateUserSettingsContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    expectedRevision: wire.number,
    onboardingComplete: wire.boolean,
    profile: wire.object({ displayName: wire.string, handle: wire.nullable(wire.string) }),
    git: wire.object({ authorName: wire.string, authorEmail: wire.string }),
    defaults: wire.object({ machineId: wire.nullable(wire.string), enterAction: wire.enum(['queue', 'steer']), appearance: wire.enum(['system', 'light', 'dark']) }),
  }))
  .output(UserSettingsViewCodec)
  .errors({ SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const reserveUserHandleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedRevision: wire.number, handle: wire.string }))
  .output(UserSettingsViewCodec)
  .errors({ SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** A principal's personal agent preferences: `revision` 0 and empty `text` before the first save. */
export const AgentPreferencesCodec = wire.object({ text: wire.string, revision: wire.number, updatedAt: wire.nullable(wire.string), updatedBy: wire.nullable(wire.string) });
export const getAgentPreferencesContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(AgentPreferencesCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const setAgentPreferencesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedRevision: wire.number, text: wire.string }))
  .output(AgentPreferencesCodec)
  .errors({ SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The caller's first steps; null when they have none: they were here before there was a list, dismissed it, or did
 * everything on it. */
export const getFirstStepsContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.nullable(FirstStepsCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Changes the caller's own list and answers it as it is then. */
export const setFirstStepsContract = gitspaceRpc.procedure().input(FirstStepsChangeCodec)
  .output(wire.nullable(FirstStepsCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

const siteErrors = { OperationFailed: rpcErrors.operationFailed };
const projectSite = { projectId: wire.string, pattern: wire.string };
/** The sites a project allows, and those that wait for a Lead. */
export const getProjectSitesContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string })).output(ProjectSitesCodec).errors(siteErrors).query();
/** Adds a site or changes one: allowed at once by a caller who may (`mayAllow`), proposed by anybody else, who changes
 * none that is there. */
export const putProjectSiteContract = gitspaceRpc.procedure().input(wire.object({ ...projectSite, level: wire.enum(BROWSER_SITE_LEVELS), app: wire.boolean })).output(ProjectSitesCodec).errors(siteErrors).mutation();
/** Allows or declines a proposed site. Agents that asked for it hear of it. */
export const decideProjectSiteContract = gitspaceRpc.procedure().input(wire.object({ ...projectSite, allow: wire.boolean })).output(ProjectSitesCodec).errors(siteErrors).mutation();
/** Takes a site off the project's list, or withdraws the caller's own proposal. It stays on people's own lists. */
export const removeProjectSiteContract = gitspaceRpc.procedure().input(wire.object(projectSite)).output(ProjectSitesCodec).errors(siteErrors).mutation();
/** The caller's answer to an agent that needs a site in their Chrome (`SiteAnswer`); `level`: at which level a caller who
 * allows sites allows it. The lists change with the caller's rights before the agent hears the answer. */
export const answerSiteQuestionContract = gitspaceRpc.procedure()
  .input(wire.object({ projectId: wire.string, workspaceId: wire.string, questionId: wire.string, answer: wire.enum(SITE_ANSWERS), level: wire.enum(BROWSER_SITE_LEVELS) }))
  .output(wire.object({})).errors(siteErrors).mutation();
/** The caller's own list. */
export const getOwnSitesContract = gitspaceRpc.procedure().input(wire.object({})).output(OwnSitesCodec).errors(siteErrors).query();
export const changeOwnSitesContract = gitspaceRpc.procedure().input(OwnSitesChangeCodec).output(OwnSitesCodec).errors(siteErrors).mutation();

/** A project's test people and its pretend sign-ins; with `workspaceId`, each with their address there. */
export const getTestPeopleContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string, workspaceId: wire.nullable(wire.string) })).output(TestPeopleCodec).errors(siteErrors).query();
export const changeTestPeopleContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string, change: TestPeopleChangeCodec })).output(TestPeopleCodec).errors(siteErrors).mutation();

/** The caller's square; a bot has none. */
export const getSquareContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.nullable(SquareCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Changes what the caller's own square remembers: closed, shown again, or what's new seen. */
export const setSquareContract = gitspaceRpc.procedure().input(SquareChangeCodec)
  .output(wire.object({})).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

/** The caller's pages after joining; null once they are through, and for everybody who didn't join with them. */
export const getJoiningContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.nullable(JoiningCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Changes what is kept of the caller's own way through them. */
export const setJoiningContract = gitspaceRpc.procedure().input(JoiningChangeCodec)
  .output(wire.object({})).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** What the team asks of somebody new. A Member gets their projects' entries to change, if they lead any. */
export const getOnboardingContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(OnboardingCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Changes it: Owners and Admins all of it, a Lead the entries for a project they lead. */
export const setOnboardingContract = gitspaceRpc.procedure().input(PlanChangeCodec)
  .output(OnboardingCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Who is new and still has something they must do: for Owners and Admins everybody, for a Lead who is in their projects. */
export const listNewcomersContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.array(NewcomerCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Leaves one of them a notice from the caller, and opens their square again. */
export const remindNewcomerContract = gitspaceRpc.procedure().input(wire.object({ principalId: wire.string }))
  .output(wire.object({})).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

export const getRuntimeSettingsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ document: RuntimeConfigDocumentCodec, schema: wire.array(RuntimeSettingSchemaItemCodec), sync: SettingsSyncStateCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

export const inferenceListContract = gitspaceRpc.procedure()
  .input(wire.object({})).output(InferenceStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const inferenceCreateContract = gitspaceRpc.procedure()
  .input(InferenceCreateInputCodec).output(InferenceStateCodec)
  .errors({ SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed }).mutation();
export const inferenceUpdateContract = gitspaceRpc.procedure()
  .input(InferenceUpdateInputCodec).output(InferenceStateCodec)
  .errors({ SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed }).mutation();
export const inferenceDeleteContract = gitspaceRpc.procedure()
  .input(InferenceDeleteInputCodec).output(InferenceStateCodec)
  .errors({ SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed }).mutation();
export const inferenceAssignContract = gitspaceRpc.procedure()
  .input(InferenceAssignInputCodec).output(InferenceStateCodec)
  .errors({ SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed }).mutation();
/** The team's inference profiles as this release holds them (`teamInferenceSchema`). `inference.list` and the four
 * after it answer and take them in the form of the releases before it, for a tab or client of one. */
const TeamInferenceCodec = runtimeWire(teamInferenceSchema, 'gitspace/team-inference/v1');
const inferenceErrors = { SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed };
export const teamInferenceContract = gitspaceRpc.procedure()
  .input(wire.object({})).output(TeamInferenceCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Every provider a profile may allow, with its chat models; `profileId` adds the servers that profile defines. */
export const modelProvidersContract = gitspaceRpc.procedure()
  .input(wire.object({ profileId: wire.optional(wire.string) })).output(runtimeWire(modelProvidersSchema, 'gitspace/model-providers/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const profileCreateContract = gitspaceRpc.procedure()
  .input(runtimeWire(profileCreateInputSchema, 'gitspace/profile-create/v1')).output(wire.object({ profileId: wire.string, team: TeamInferenceCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const profileSaveContract = gitspaceRpc.procedure()
  .input(runtimeWire(profileSaveInputSchema, 'gitspace/profile-save/v1')).output(TeamInferenceCodec).errors(inferenceErrors).mutation();
/** Makes a profile the team's default: the projects that follow the default use it from their next message. */
export const profileDefaultContract = gitspaceRpc.procedure()
  .input(runtimeWire(profileDefaultInputSchema, 'gitspace/profile-default/v1')).output(TeamInferenceCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Gives a project a profile, or lets it follow the team's default. */
export const profileProjectContract = gitspaceRpc.procedure()
  .input(runtimeWire(profileProjectInputSchema, 'gitspace/profile-project/v1')).output(TeamInferenceCodec).errors(inferenceErrors).mutation();
/** Renames or deletes a role of a profile, and changes what names it: roles that fall back to it, people's own choices
 * and the automations of the profile's projects, which start with Main once it is deleted. */
export const roleChangeContract = gitspaceRpc.procedure()
  .input(runtimeWire(roleChangeInputSchema, 'gitspace/role-change/v1')).output(runtimeWire(roleChangeSchema, 'gitspace/role-changed/v1')).errors(inferenceErrors).mutation();
/** What the GitSpace assistant answers with: a profile and, in it, a model. */
export const assistantInferenceContract = gitspaceRpc.procedure()
  .input(runtimeWire(assistantInferenceInputSchema, 'gitspace/assistant-inference/v1')).output(TeamInferenceCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** The caller's own models for the roles of their projects' profiles, for the turns they start. */
const PersonModelsCodec = runtimeWire(personModelsSchema, 'gitspace/person-models/v1');
export const listPersonModelsContract = gitspaceRpc.procedure()
  .input(wire.object({})).output(PersonModelsCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const setPersonModelContract = gitspaceRpc.procedure()
  .input(runtimeWire(personModelInputSchema, 'gitspace/person-model/v1')).output(PersonModelsCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** A spoken clip of a narration line or a voice sample (`speechClipInputSchema`). */
export const speechClipContract = gitspaceRpc.procedure()
  .input(SpeechClipInputCodec).output(SpeechClipCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

export const updateMachineNotesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ machineId: wire.string, notes: wire.string }))
  .output(FleetMachineViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const updateMachineAgentAttachContract = gitspaceRpc
  .procedure()
  .input(wire.object({ machineId: wire.string, agentsMayAttach: wire.boolean }))
  .output(FleetMachineViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const sleepMachineContract = gitspaceRpc
  .procedure()
  .input(wire.object({ machineId: wire.string, discardConfirmation: wire.optional(MachineDiscardConfirmationCodec) }))
  .output(FleetMachineViewCodec)
  .errors({ MachineDiscardRequired: rpcErrors.machineDiscardRequired, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const resumeMachineContract = gitspaceRpc
  .procedure()
  .input(wire.object({ machineId: wire.string }))
  .output(FleetMachineViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const destroyMachineContract = gitspaceRpc
  .procedure()
  .input(wire.object({ machineId: wire.string, discardConfirmation: wire.optional(MachineDiscardConfirmationCodec) }))
  .output(wire.object({ machineId: wire.string, removed: wire.boolean }))
  .errors({ MachineDiscardRequired: rpcErrors.machineDiscardRequired, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Removes a paired computer from the account; cloud machines are destroyed with `machine.destroy` instead. */
export const removeMachineContract = gitspaceRpc
  .procedure()
  .input(wire.object({ machineId: wire.string }))
  .output(wire.object({ machineId: wire.string, removed: wire.boolean }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Gives a machine to a person or bot of the account, or to the team (`owner: null`). */
export const setMachineOwnerContract = gitspaceRpc
  .procedure()
  .input(wire.object({ machineId: wire.string, owner: wire.nullable(wire.string) }))
  .output(FleetMachineViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

const MachineProfilesViewCodec = runtimeWire(MachineProfilesViewSchema, 'gitspace/machine-profiles/v3');
/** The team's machine profile library, each profile's versions newest first, each machine's readiness, the version of
 * each profile approved for team machines and the proposals, newest first. */
export const listMachineProfilesContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(MachineProfilesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Creates a profile (no `id`) or saves a new version of one, and approves the saved version for team machines with
 * the caller's passkey (`hash`: its content's `machineProfileHash`); answers with the library. */
export const saveMachineProfileContract = gitspaceRpc.procedure().input(runtimeWire(MachineProfileSaveSchema, 'gitspace/machine-profile-save/v1'))
  .output(MachineProfilesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Removes a profile, its versions, readiness, team approval and proposals; a revision naming it no longer finds it. */
export const removeMachineProfileContract = gitspaceRpc.procedure().input(wire.object({ id: wire.string }))
  .output(MachineProfilesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** A Lead proposes a new profile, or a new version of one written against version `base`. */
export const proposeMachineProfileContract = gitspaceRpc.procedure().input(runtimeWire(ProfileProposalInputSchema, 'gitspace/machine-profile-proposal/v1'))
  .output(MachineProfilesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Approves an open proposal with a passkey: its content (`hash`) is saved as the next version, by its proposer, and
 * approved for team machines. `against`: the profile's current version the approver reviewed it against (null: a new
 * profile, or one with no version). */
export const approveMachineProfileProposalContract = gitspaceRpc.procedure()
  .input(wire.object({ proposalId: wire.string, hash: wire.string, against: wire.nullable(wire.integer({ min: 1 })) }))
  .output(MachineProfilesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Declines an open proposal, with a reason its proposer is told. */
export const declineMachineProfileProposalContract = gitspaceRpc.procedure().input(wire.object({ proposalId: wire.string, reason: wire.string }))
  .output(MachineProfilesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Approves version `hash` of profile `id`, its current version, for team machines with a passkey: a version saved
 * before saves approved it. */
export const approveMachineProfileForTeamContract = gitspaceRpc.procedure().input(wire.object({ id: wire.string, hash: wire.string }))
  .output(MachineProfilesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

/** Records a decision on one machine for a profile's current version (`hash`): its owner approves (with a passkey) or
 * declines on a personal machine; an Owner or Admin declines on any machine, and lifts a decline on a team machine. */
export const decideMachineProfileOnMachineContract = gitspaceRpc.procedure().input(runtimeWire(MachineProfileDecisionInputSchema, 'gitspace/machine-profile-decision/v1'))
  .output(MachineProfilesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

// Approved scripts (TEAMS-DESIGN §14). Each answers with the script as it reads after the call, or the scripts.
const ApprovedScriptCodec = runtimeWire(ApprovedScriptViewSchema, 'gitspace/approved-script/v1');
/** The approved scripts the caller may see: the team's, those of projects they are in (every project's for Owners and
 * Admins), their own and the bots' they manage. */
export const listApprovedScriptsContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(runtimeWire(z.array(ApprovedScriptViewSchema), 'gitspace/approved-scripts/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** A script the caller may see, with its usage history (`ApprovedScriptDetailSchema`). */
export const getApprovedScriptContract = gitspaceRpc.procedure().input(wire.object({ scriptId: wire.string }))
  .output(runtimeWire(ApprovedScriptDetailSchema, 'gitspace/approved-script-detail/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Who could approve a version for a scope: their role decides it and they may use every secret it needs. */
export const scriptApproversContract = gitspaceRpc.procedure().input(runtimeWire(ScriptApproversInputSchema, 'gitspace/script-approvers-input/v1'))
  .output(runtimeWire(z.array(ScriptApproverSchema), 'gitspace/script-approvers/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Version `n` of a script the caller may see, as the approval card shows it to them (`ScriptReviewSchema`). */
export const scriptReviewContract = gitspaceRpc.procedure().input(runtimeWire(ScriptReviewInputSchema, 'gitspace/script-review-input/v1'))
  .output(runtimeWire(ScriptReviewSchema, 'gitspace/script-review/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** What surrounds version `n` for the caller (`ScriptStandingSchema`): the files it runs, and what people asked. */
export const scriptStandingContract = gitspaceRpc.procedure().input(runtimeWire(ScriptReviewInputSchema, 'gitspace/script-review-input/v1'))
  .output(runtimeWire(ScriptStandingSchema, 'gitspace/script-standing/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** What a file version `n` runs holds. The caller has then opened it, which approving the version needs of each. */
export const openScriptFileContract = gitspaceRpc.procedure().input(runtimeWire(OpenScriptFileInputSchema, 'gitspace/script-file-open/v1'))
  .output(runtimeWire(OpenedScriptFileSchema, 'gitspace/script-file/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** The requests about waiting versions the caller sent or got, and the versions their agents are stuck on. */
export const scriptAsksContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(runtimeWire(ScriptAsksSchema, 'gitspace/script-asks/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Asks people about a waiting version, or answers such a request; each answers as `scripts.asks` then does. */
export const askAboutScriptContract = gitspaceRpc.procedure().input(runtimeWire(AskAboutScriptInputSchema, 'gitspace/script-ask/v1'))
  .output(runtimeWire(ScriptAsksSchema, 'gitspace/script-asks/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const answerScriptAskContract = gitspaceRpc.procedure().input(runtimeWire(AnswerScriptAskInputSchema, 'gitspace/script-answer/v1'))
  .output(runtimeWire(ScriptAsksSchema, 'gitspace/script-asks/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const approveScriptContract = gitspaceRpc.procedure().input(runtimeWire(ApproveScriptInputSchema, 'gitspace/script-approve/v1'))
  .output(ApprovedScriptCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const declineScriptContract = gitspaceRpc.procedure().input(runtimeWire(DeclineScriptInputSchema, 'gitspace/script-decline/v1'))
  .output(ApprovedScriptCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const requestScriptChangesContract = gitspaceRpc.procedure().input(runtimeWire(RequestScriptChangesInputSchema, 'gitspace/script-request-changes/v1'))
  .output(ApprovedScriptCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const forwardScriptContract = gitspaceRpc.procedure().input(runtimeWire(ForwardScriptInputSchema, 'gitspace/script-forward/v1'))
  .output(ApprovedScriptCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const revokeScriptContract = gitspaceRpc.procedure().input(runtimeWire(RevokeScriptInputSchema, 'gitspace/script-revoke/v1'))
  .output(ApprovedScriptCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const editScriptContract = gitspaceRpc.procedure().input(runtimeWire(EditScriptInputSchema, 'gitspace/script-edit/v1'))
  .output(ApprovedScriptCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

/** The caller's own SSH identity: the one their own machines use (a bot's for a bot), null until their first own
 * machine creates it. The team machines' identity is `settings.state`'s `git`. */
export const getGitIdentityContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.nullable(GitIdentityViewCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

export const listProjectSecretsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(wire.array(ListedProjectSecretCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

export const putProjectSecretContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, name: wire.string, value: wire.string }))
  .output(ProjectSecretMetadataCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const deleteProjectSecretContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, name: wire.string }))
  .output(wire.object({ deleted: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const listAccountSecretsContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.array(ListedAccountSecretCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const putAccountSecretContract = gitspaceRpc.procedure().input(wire.object({ name: wire.string, value: wire.string }))
  .output(AccountSecretMetadataCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const deleteAccountSecretContract = gitspaceRpc.procedure().input(wire.object({ name: wire.string }))
  .output(wire.object({ deleted: wire.boolean })).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const grantAccountSecretContract = gitspaceRpc.procedure().input(wire.object({
  name: wire.string, projectId: wire.string, projectSpaceEnabled: wire.boolean, workspacesEnabled: wire.boolean,
})).output(AccountSecretMetadataCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const revokeAccountSecretContract = gitspaceRpc.procedure().input(wire.object({ name: wire.string, projectId: wire.string }))
  .output(AccountSecretMetadataCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** A team or project secret's rule: as stored, or today's behaviour while none is. */
export const getSecretRuleContract = gitspaceRpc.procedure().input(wire.object(SecretRuleTargetFields))
  .output(SecretRuleViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Sets a team or project secret's rule (`rule`), or forbids or allows its cleared shell (`shellForbidden`); either
 * spends a `secret.rule.set` step-up. Forbidding a shell-delivered secret's shell moves it to approved scripts. */
export const setSecretRuleContract = gitspaceRpc.procedure().input(wire.object({
  ...SecretRuleTargetFields,
  change: wire.union([
    wire.object({ kind: wire.literal('rule'), rule: SecretRuleCodec }),
    wire.object({ kind: wire.literal('shellForbidden'), forbidden: wire.boolean }),
  ]),
})).output(SecretRuleViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
const PersonalSecretTargetFields = { projectId: wire.string, name: wire.string };
/** The caller's own values for what their projects ask, set or not; nobody else's, Owners' included. */
export const listPersonalSecretsContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.array(PersonalSecretCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Sets or replaces the caller's own value for a project's ask; the value is never returned. */
export const setPersonalSecretContract = gitspaceRpc.procedure().input(wire.object({ ...PersonalSecretTargetFields, value: wire.string }))
  .output(PersonalSecretCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const deletePersonalSecretContract = gitspaceRpc.procedure().input(wire.object(PersonalSecretTargetFields))
  .output(wire.object({ deleted: wire.boolean })).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Narrows the project's rule for the caller's own value (`rule`), or returns it to the project's rule (null). */
export const setPersonalSecretRuleContract = gitspaceRpc.procedure().input(wire.object({ ...PersonalSecretTargetFields, rule: wire.nullable(SecretRuleCodec) }))
  .output(PersonalSecretCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** A bot's own secrets, called for the bot under "Settings for" (`?as=<bot>`); a person has none here. */
export const listBotSecretsContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.array(BotSecretCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Adds a bot's secret with what it unlocks, or replaces its value (and what it unlocks); the value is never returned. */
export const setBotSecretContract = gitspaceRpc.procedure().input(wire.object({ name: wire.string, description: wire.string, value: wire.string }))
  .output(BotSecretCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const deleteBotSecretContract = gitspaceRpc.procedure().input(wire.object({ name: wire.string }))
  .output(wire.object({ deleted: wire.boolean })).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Sets the rule of a bot's secret: whether only while the bot holds the workspace, and its delivery (approved scripts,
 * or once its sponsor approves each use). */
export const setBotSecretRuleContract = gitspaceRpc.procedure().input(wire.object({ name: wire.string, rule: SecretRuleCodec }))
  .output(BotSecretCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const listSecretAsksContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string }))
  .output(wire.array(SecretAskCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Adds an ask, or changes its description. */
export const setSecretAskContract = gitspaceRpc.procedure().input(wire.object({ ...PersonalSecretTargetFields, description: wire.string }))
  .output(SecretAskCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Removes an ask and every person's value for it. */
export const deleteSecretAskContract = gitspaceRpc.procedure().input(wire.object(PersonalSecretTargetFields))
  .output(wire.object({ deleted: wire.boolean })).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Sets the project's rule for an ask, which bounds every holder's value; spends a `secret.rule.set` step-up naming the
 * ask. A holder's narrowing the new rule no longer bounds (one that would widen it) is dropped, so their value reads
 * the new rule; `cleared` counts them. */
export const setSecretAskRuleContract = gitspaceRpc.procedure().input(wire.object({ ...PersonalSecretTargetFields, rule: SecretRuleCodec }))
  .output(wire.object({ ask: SecretAskCodec, cleared: wire.number })).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Who a project's asks wait for, and who set theirs, by name. For its Leads (`secrets.rules`). */
export const secretAskPeopleContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string }))
  .output(wire.array(SecretAskPeopleCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Who told the caller they have no value for an ask of theirs, oldest first. */
export const secretAsksWaitingContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.array(SecretAskToldCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Answers someone who has no value for an ask: where to get one, that they need none (`excused`: the project stops
 * asking them), or, for someone excused, asks them again. */
export const answerSecretAskContract = gitspaceRpc.procedure().input(wire.object({
  ...PersonalSecretTargetFields, principalId: wire.string,
  answer: wire.union([wire.object({ kind: wire.literal('where'), text: wire.string }), wire.object({ kind: wire.literal('excused') }), wire.object({ kind: wire.literal('again') })]),
})).output(SecretAskPeopleCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Whether each value the caller's projects ask for is wanted of them, by whom, and what they said if they have none. */
export const askedPersonalSecretsContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.array(PersonalSecretAskedCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Tells whoever asks for a value that the caller has none; `note` may be empty. Setting a value withdraws it. */
export const declinePersonalSecretContract = gitspaceRpc.procedure().input(wire.object({ ...PersonalSecretTargetFields, note: wire.string }))
  .output(PersonalSecretAskedCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** What uses each secret the caller sees, among what they see: other people's own scripts are never named. A secret
 * nothing uses is left out. */
export const secretUsesContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(wire.array(SecretUsesCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const getConfigurationValuesContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.optional(wire.string) }))
  .output(ConfigurationValuesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const putConfigurationValueContract = gitspaceRpc.procedure().input(wire.object({
  scope: wire.enum(['global', 'project']), projectId: wire.optional(wire.string), name: wire.string, value: wire.string,
})).output(ConfigurationValuesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const deleteConfigurationValueContract = gitspaceRpc.procedure().input(wire.object({
  scope: wire.enum(['global', 'project']), projectId: wire.optional(wire.string), name: wire.string,
})).output(ConfigurationValuesViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

export const getWorkspaceEnvironmentContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string }))
  .output(WorkspaceEnvironmentViewCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .query();

export const putWorkspaceEnvironmentBundleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, bundleJson: wire.string }))
  .output(WorkspaceEnvironmentViewCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const setWorkspaceEnvironmentProfileContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, profile: wire.string }))
  .output(WorkspaceEnvironmentViewCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const putWorkspaceEnvironmentValueContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, scope: wire.enum(['global', 'project', 'workspace']), name: wire.string, value: wire.string }))
  .output(WorkspaceEnvironmentViewCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const deleteWorkspaceEnvironmentValueContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, scope: wire.enum(['global', 'project', 'workspace']), name: wire.string }))
  .output(WorkspaceEnvironmentViewCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const approveWorkspaceEnvironmentExecutionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, scope: wire.enum(['project', 'workspace']), executionHash: wire.string, level: wire.optional(wire.enum(['read', 'interact', 'full'])) }))
  .output(WorkspaceEnvironmentViewCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const revokeWorkspaceEnvironmentApprovalContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, scope: wire.enum(['project', 'workspace']), executionHash: wire.string }))
  .output(WorkspaceEnvironmentViewCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Accepted by the account and dispatched to `machineId`, which must be a ready (or resumable paused) cache of the workspace. */
export const runWorkspaceEnvironmentChecksContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, machineId: wire.string, runId: wire.string, deadlineAt: wire.optional(wire.string) }))
  .output(LifecycleRunCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Accepted by the account and dispatched to `machineId`, which must be a ready (or resumable paused) cache of the workspace. */
export const runWorkspaceEnvironmentPhaseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, machineId: wire.string, runId: wire.string, phase: wire.enum(['cloud/provision', 'machine/prepare', 'workspace/materialize', 'workspace/dematerialize', 'cloud/destroy']), rerun: wire.nullable(wire.boolean), interactive: wire.optional(wire.boolean), deadlineAt: wire.optional(wire.string) }))
  .output(LifecycleRunCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const cancelWorkspaceEnvironmentRunContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, runId: wire.string }))
  .output(LifecycleRunCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const getWorkspaceEnvironmentRunLogContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, runId: wire.string, offset: wire.nullable(wire.number) }))
  .output(wire.object({ output: wire.string, nextOffset: wire.nullable(wire.number), cursor: wire.number }))
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .query();

/** A workspace service's managed keys and the unexpired tokens issued for its workspace URLs. */
export const getWorkspaceServiceTokensContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, service: wire.string }))
  .output(runtimeWire(ServiceTokensViewSchema, 'gitspace/service-tokens/v1'))
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Signs an app token for the service (8 hours at most), with a refresh token when asked; shown once. */
export const mintWorkspaceServiceTokenContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, service: wire.string, port: wire.optional(wire.string), subject: wire.string, ttlSeconds: wire.optional(wire.number), refresh: wire.optional(wire.boolean) }))
  .output(runtimeWire(ServiceTokenGrantSchema, 'gitspace/service-token-grant/v1'))
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** A new key signs from now; every earlier key of the service stops verifying, ending the tokens it signed. */
export const rotateWorkspaceServiceTokenKeyContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, service: wire.string }))
  .output(runtimeWire(ServiceTokensViewSchema, 'gitspace/service-tokens/v1'))
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Ends one issued token and, when it came with a refresh token, its refresh chain. */
export const revokeWorkspaceServiceTokenContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, service: wire.string, url: wire.string, tokenId: wire.string }))
  .output(runtimeWire(ServiceTokensViewSchema, 'gitspace/service-tokens/v1'))
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Active shares (public lease, share links, GitHub repo access) for one workspace service URL. */
export const getWorkspaceServiceSharesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, hostname: wire.string }))
  .output(runtimeWire(ServiceSharesViewSchema, 'gitspace/service-shares/v1'))
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Grants a share on a workspace service URL: a public open lease, a private share link, GitHub repo access, or one `path` open until it is ended (`route`). */
export const createWorkspaceServiceShareContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    spaceId: wire.string,
    hostname: wire.string,
    mode: runtimeWire(ServiceShareModeSchema, 'gitspace/service-share-mode/v1'),
    ttlSeconds: wire.optional(wire.nullable(wire.number)),
    label: wire.optional(wire.nullable(wire.string)),
    path: wire.optional(wire.nullable(wire.string)),
  }))
  .output(runtimeWire(CreateServiceShareResultSchema, 'gitspace/service-share-created/v1'))
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Immediately revokes one share on a workspace service URL; any active cookies for it stop verifying at once. */
export const revokeWorkspaceServiceShareContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, hostname: wire.string, shareId: wire.string }))
  .output(runtimeWire(ServiceSharesViewSchema, 'gitspace/service-shares/v1'))
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed })
  .mutation();

const EnvironmentSnapshotCodec = runtimeWire(EnvironmentSnapshotSchema, 'gitspace/environment-snapshot/v1');
const EnvironmentRevisionCodec = runtimeWire(EnvironmentRevisionSchema, 'gitspace/environment-revision/v1');
const EnvironmentRevisionsViewCodec = runtimeWire(EnvironmentRevisionsViewSchema, 'gitspace/environment-revisions/v1');
/** A project's Environment revisions, newest first, and its current saved one. */
export const listEnvironmentRevisionsContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string }))
  .output(EnvironmentRevisionsViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const getEnvironmentRevisionContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string, n: wire.number }))
  .output(EnvironmentRevisionCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Saves `snapshot` as the next revision, which becomes current; refused when the current revision is no longer
 * `expected` (null: none yet). */
export const saveEnvironmentRevisionContract = gitspaceRpc.procedure()
  .input(wire.object({ projectId: wire.string, expected: wire.nullable(wire.number), snapshot: EnvironmentSnapshotCodec, summary: wire.string }))
  .output(EnvironmentRevisionsViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Saves revision `n`'s snapshot as the next revision; history is kept. */
export const rollBackEnvironmentRevisionContract = gitspaceRpc.procedure()
  .input(wire.object({ projectId: wire.string, n: wire.number, expected: wire.nullable(wire.number) }))
  .output(EnvironmentRevisionsViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Proposes `snapshot` against the current revision; a Lead, Owner or Admin approves or declines it. */
export const proposeEnvironmentRevisionContract = gitspaceRpc.procedure()
  .input(wire.object({ projectId: wire.string, snapshot: EnvironmentSnapshotCodec, summary: wire.string }))
  .output(EnvironmentRevisionsViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Approves proposal `n`: its change, re-applied to the current revision when a newer one was saved since, becomes
 * current. Refused when the change no longer applies. */
export const approveEnvironmentRevisionContract = gitspaceRpc.procedure()
  .input(wire.object({ projectId: wire.string, n: wire.number }))
  .output(EnvironmentRevisionsViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const declineEnvironmentRevisionContract = gitspaceRpc.procedure()
  .input(wire.object({ projectId: wire.string, n: wire.number, reason: wire.string }))
  .output(EnvironmentRevisionsViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** The project's one automatic import: while its import is pending, reads `AGENTS.md`, `CLAUDE.md` and `.gitspace/` at
 * the base branch of its first repository and proposes what it found. Afterwards it reads nothing. */
export const importEnvironmentContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string }))
  .output(EnvironmentRevisionsViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** The same read and proposal at any time, unless an import's proposal is still open. */
export const reimportEnvironmentContract = gitspaceRpc.procedure().input(wire.object({ projectId: wire.string }))
  .output(EnvironmentRevisionsViewCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

/** The caller's own connections and the team's, each with its `scope`. Every connection procedure below names the
 * `scope` it acts on: a team connection's changes are Owners' and Admins' (`procedurePolicyFor`), a personal one is the
 * caller's own. */
export const listMcpConnectionsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(McpConnectionViewCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** `clientSecret` is the write-only secret of a pre-registered OAuth client (`transport.signIn.hasSecret`); it is sealed
 * in the vault and never returned. On update, omitting it keeps the stored secret while the address and client id stay. */
export const createMcpConnectionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connection: McpConnectionDraftCodec, clientSecret: wire.optional(wire.string) }))
  .output(McpConnectionViewCodec)
  .errors({ McpInvalid: rpcErrors.mcpInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const updateMcpConnectionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string, expectedRevision: wire.number, connection: McpConnectionDraftCodec, clientSecret: wire.optional(wire.string) }))
  .output(McpConnectionViewCodec)
  .errors({ McpNotFound: rpcErrors.mcpNotFound, McpRevisionConflict: rpcErrors.mcpRevisionConflict, McpInvalid: rpcErrors.mcpInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Turns a connection of any kind, a Composio plugin too, off for every project, or on again where it was. */
export const setMcpConnectionEnabledContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string, expectedRevision: wire.number, enabled: wire.boolean }))
  .output(McpConnectionViewCodec)
  .errors({ McpNotFound: rpcErrors.mcpNotFound, McpRevisionConflict: rpcErrors.mcpRevisionConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const deleteMcpConnectionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string, expectedRevision: wire.number }))
  .output(wire.object({ connectionId: wire.string, deleted: wire.boolean }))
  .errors({ McpNotFound: rpcErrors.mcpNotFound, McpRevisionConflict: rpcErrors.mcpRevisionConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const getMcpConnectionStatusContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string }))
  .output(McpConnectionViewCodec)
  .errors({ McpNotFound: rpcErrors.mcpNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Starts a server not yet saved on the machine it is pinned to and lists its tools (TEAMS-DESIGN §13), without its
 * secret bindings: GitSpace hands those over only in a project's workspaces. A personal server is tested on one of the
 * caller's machines, a team server on a team machine (Owners' and Admins', `procedurePolicyFor`). Saves nothing. */
export const testMcpConnectionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connection: McpConnectionDraftCodec }))
  .output(wire.object({ tools: wire.array(wire.object({ name: wire.string, description: wire.nullable(wire.string) })) }))
  .errors({ McpInvalid: rpcErrors.mcpInvalid, McpHostOffline: rpcErrors.mcpHostOffline, OperationFailed: rpcErrors.operationFailed })
  .mutation();

const AssistantPluginsCodec = wire.object({ kept: wire.array(wire.string) });
/** The caller's own connections they keep from their assistant (Slack, Cmd+K), by id: it uses all others of theirs. */
export const getAssistantPluginsContract = gitspaceRpc.procedure().input(wire.object({})).output(AssistantPluginsCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Lets the caller's assistant use one of their own connections, or keeps it from it. */
export const setAssistantPluginContract = gitspaceRpc.procedure().input(wire.object({ connectionId: wire.string, on: wire.boolean })).output(AssistantPluginsCodec)
  .errors({ McpNotFound: rpcErrors.mcpNotFound, OperationFailed: rpcErrors.operationFailed }).mutation();

/** The tools of the caller's plugins their MCP connection gets by name (`mcp-way.ts`), each with its server's own schema
 * and annotations; `problems`: a plugin whose tools could not be read, and why. */
export const listPluginToolsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({
    tools: wire.array(wire.object({ name: wire.string, plugin: wire.string, description: wire.string, inputSchema: CodemodeJsonCodec, annotations: CodemodeJsonCodec })),
    problems: wire.array(wire.object({ plugin: wire.string, problem: wire.string })),
  }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Uses one of them, with the login of its plugin; `result` is its server's own (`content`, `structuredContent`,
 * `isError`). */
export const callPluginToolContract = gitspaceRpc
  .procedure()
  .input(wire.object({ name: wire.string, arguments: wire.optional(CodemodeJsonCodec) }))
  .output(wire.object({ result: CodemodeJsonCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Starts OAuth sign-in for a Streamable HTTP or SSE connection: returns the authorization server's page to open, or
 * null when the stored grant was refreshed without one. The account Worker's callback finishes it. */
export const signInMcpConnectionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string }))
  .output(wire.object({ authorizationUrl: wire.nullable(wire.string) }))
  .errors({ McpNotFound: rpcErrors.mcpNotFound, McpInvalid: rpcErrors.mcpInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** A Durable Object whose storage was quarantined (it wrote past its budget, or the platform's watchdog stopped it) or
 * that passed one of the watchdog's alert thresholds. `resolvedAt` is null while the incident is active: an alert
 * resolves when a later watchdog run finds the object back under every threshold, or when it is dismissed; a
 * quarantine resolves only when the object is resumed. */
export const StorageIncidentCodec = wire.object({
  objectId: wire.string,
  className: wire.string,
  name: wire.nullable(wire.string),
  kind: wire.enum(['quarantine', 'alert']),
  reason: wire.string,
  at: wire.string,
  resolvedAt: wire.nullable(wire.string),
});
export type StorageIncidentView = InputOf<typeof StorageIncidentCodec>;
/** The active storage incidents and those resolved in the last seven days, oldest first. */
export const storageIncidentsListContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(StorageIncidentCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Resumes a quarantined object and resolves its incident, or dismisses an alert. Requires account administration. */
export const storageIncidentsResumeContract = gitspaceRpc
  .procedure()
  .input(wire.object({ objectId: wire.string }))
  .output(wire.object({ resumed: wire.boolean }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Pauses an object now (its storage refuses all work until resumed) and lists it as quarantined. Requires account
 * administration. */
export const storageIncidentsPauseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ objectId: wire.string, reason: wire.string }))
  .output(wire.object({ quarantined: wire.boolean }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** What one object stores, read without running its code, paused or not: each table's row count, largest first, and
 * the newest rows of the largest tables with every value cut short. */
export const StorageInspectionCodec = wire.object({
  objectId: wire.string,
  className: wire.string,
  name: wire.nullable(wire.string),
  databaseBytes: wire.number,
  quarantined: wire.boolean,
  reason: wire.nullable(wire.string),
  tables: wire.array(wire.object({ name: wire.string, rows: wire.number })),
  newest: wire.array(wire.object({ table: wire.string, rows: wire.array(wire.record(wire.string)) })),
});
export type StorageInspectionView = InputOf<typeof StorageInspectionCodec>;
/** Reads one object's storage for analysis (`StorageInspectionCodec`). Requires account administration. */
export const storageIncidentsInspectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ objectId: wire.string }))
  .output(StorageInspectionCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** The tenant's GitHub App, its installations and its latest webhook deliveries. */
export const githubStateContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(GitHubStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** The manifest form that creates the tenant's App on GitHub; its one-time state is consumed by the creation callback. */
export const githubAppStartContract = gitspaceRpc
  .procedure()
  .input(wire.object({ owner: GitHubAppOwnerCodec }))
  .output(GitHubAppManifestFormCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The App's GitHub install page, carrying a one-time state the setup callback must present. Started from a project,
 * the state names the project's repository owner, so its install is kept when an owner there approves it. */
export const githubInstallStartContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.optional(wire.string) }))
  .output(wire.object({ url: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Forget an install request. GitHub keeps the request until an organization owner answers it. */
export const githubRequestCancelContract = gitspaceRpc
  .procedure()
  .input(wire.object({ requestId: wire.string }))
  .output(GitHubStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Record an install request this browser made on GitHub when GitHub returned without GitSpace's state (it drops it
 * on its own pages): for the project's repository owner when it started from that project. */
export const githubRequestRecordContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.optional(wire.string) }))
  .output(GitHubStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Keep an installation that waits for confirmation; it answers the oldest request whose organization was unknown. */
export const githubInstallationConfirmContract = gitspaceRpc
  .procedure()
  .input(wire.object({ installationId: wire.integer() }))
  .output(GitHubStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Uninstall the App from an account on GitHub: a kept installation, or one waiting for confirmation. */
export const githubInstallationUninstallContract = gitspaceRpc
  .procedure()
  .input(wire.object({ installationId: wire.integer() }))
  .output(GitHubStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Stop showing a kept installation someone uninstalled on GitHub. */
export const githubUninstalledDismissContract = gitspaceRpc
  .procedure()
  .input(wire.object({ installationId: wire.integer() }))
  .output(GitHubStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Empty the list of installations GitSpace removed. */
export const githubRemovedClearContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(GitHubStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The caller's own GitHub: the login agents may post as for them, and the tokens they connected (never a value). */
export const githubPersonGetContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(GitHubPersonCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** The private address GitHub gives the caller's connected account, by which it links commits to them. Asks GitHub. */
export const githubPersonEmailContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ email: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** Save the caller's own GitHub login (null forgets it): automations deliver nothing it authored. */
export const githubPersonSetContract = gitspaceRpc
  .procedure()
  .input(wire.object({ login: wire.nullable(wire.string) }))
  .output(GitHubPersonCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Start signing the caller in with the account's GitHub App: the browser opens `url` on GitHub, which returns to
 * `/github/callback` and then to Settings › Profile with `github-sign-in=<state>` for `github.person.connect`. */
export const githubPersonSignInContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ url: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Finish the caller's sign-in `state` (only theirs): GitHub's code becomes their App user token, kept as theirs. */
export const githubPersonConnectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ state: wire.string }))
  .output(GitHubPersonCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Store a fine-grained personal access token as the caller's, after GitHub names its login. */
export const githubPersonTokenSetContract = gitspaceRpc
  .procedure()
  .input(wire.object({ token: wire.string }))
  .output(GitHubPersonCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Forget one of the caller's connected tokens. */
export const githubPersonDisconnectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ kind: wire.enum(['app-user', 'fine-grained']) }))
  .output(GitHubPersonCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Whether a project's agent can read its GitHub repository, and if not, how it gets access. */
export const githubProjectAccessContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(GitHubProjectAccessCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** Each of a project's repositories with whether the cloud reads it, in `github.projectAccess`'s terms. */
export const githubRepositoryAccessContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(wire.array(GitHubRepositoryReachCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** A repository address before any project holds it: its normalized URL, default branch, and whether the cloud reads it. */
export const githubRemoteAccessContract = gitspaceRpc
  .procedure()
  .input(wire.object({ url: wire.string }))
  .output(GitHubRemoteReachCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** Replace the App's private key with one generated on GitHub; it is stored only after GitHub accepts it. */
export const githubAppRotateKeyContract = gitspaceRpc
  .procedure()
  .input(wire.object({ privateKey: wire.string }))
  .output(GitHubStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Removes the team's GitHub App from GitSpace: uninstalls it everywhere, ends the sign-ins people made through it, and
 * deletes its keys. GitHub deletes the App itself only on its own page, `deleteUrl`. `left`: accounts it could not be
 * uninstalled from, where deleting the App ends it. `people`: how many had signed in through it. */
export const githubAppRemoveContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ state: GitHubStateCodec, deleteUrl: wire.string, left: wire.array(wire.string), people: wire.integer({ min: 0 }) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The team's Slack app: the manifest link that creates it, whether credentials are saved and it is installed, and the
 * channels it posts to. No secret is ever returned. */
export const slackGetContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(SlackStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** Saves the app's client id, client secret and signing secret, sealed in the vault; refused while it is installed. */
export const slackCredentialsSetContract = gitspaceRpc
  .procedure()
  .input(SlackCredentialsCodec)
  .output(SlackStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Slack's install page for the app, carrying a one-time state the OAuth callback must present. */
export const slackInstallContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ url: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Revokes the bot token in Slack and forgets the app, its credentials and its channels. */
export const slackDisconnectContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(SlackStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Adds a channel the bot is a member of, or replaces its projects and kinds of posts. */
export const slackChannelsSetContract = gitspaceRpc
  .procedure()
  .input(SlackChannelSetCodec)
  .output(SlackStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Stops posting to a channel. */
export const slackChannelsRemoveContract = gitspaceRpc
  .procedure()
  .input(wire.object({ channelId: wire.string }))
  .output(SlackStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Turns Slack's Agents & AI Apps surface on or off: the manifest asks for it, and an install without its scope is
 * asked to update. */
export const slackAssistantViewSetContract = gitspaceRpc
  .procedure()
  .input(SlackAssistantViewSetCodec)
  .output(SlackStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Picks a specific team model for Slack's @GitSpace assistant (null: use the team's default inference profile). */
export const slackModelSetContract = gitspaceRpc
  .procedure()
  .input(SlackAssistantModelSetCodec)
  .output(SlackStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The caller's own Slack links: the Slack users @GitSpace answers with what the caller sees. */
export const slackLinksGetContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(SlackLinksCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** The Slack user and workspace a reply's one-time link names, for the confirm step; it binds nothing. */
export const slackLinkPreviewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ token: wire.string }))
  .output(SlackLinkOfferCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** Links the Slack user a reply's one-time link names to the caller, from a browser; the link is spent. Refused when
 * that Slack user is linked to someone else on the team. */
export const slackLinkConfirmContract = gitspaceRpc
  .procedure()
  .input(wire.object({ token: wire.string }))
  .output(SlackLinksCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Unlinks one of the caller's own Slack users. */
export const slackLinkRemoveContract = gitspaceRpc
  .procedure()
  .input(wire.object({ slackUserId: wire.string }))
  .output(SlackLinksCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** A change the assistant made for the asker: `making` began and it is not known how it went; `confirm` waits for their
 * passkey at `confirmUrl`; `failed` says why in `reason`, a refusal too. */
export const AssistantChangeCodec = wire.object({
  title: wire.string, state: wire.enum(['making', 'done', 'confirm', 'failed']), reason: wire.nullable(wire.string), confirmUrl: wire.nullable(wire.string),
  workspace: wire.nullable(wire.object({ projectId: wire.string, workspaceId: wire.string, name: wire.string, url: wire.string })),
});
/** A workspace whose agent the assistant set to work: how it is in the board's words, whether a person is next, and what
 * its agent last said to what the assistant sent it. */
export const AssistantAgentCodec = wire.object({
  projectId: wire.string, workspaceId: wire.string, name: wire.string, url: wire.string, working: wire.boolean, state: wire.string, needsYou: wire.boolean, said: wire.nullable(wire.string),
});
/** Where a question to the GitSpace assistant is. `state` is about its answer only: `working` (not written yet),
 * `answered`, or `failed` (`answer` says why); whether an agent it set to work still goes is that agent's `working`.
 * `thread` continues the conversation. */
export const AssistantAnswerCodec = wire.object({
  thread: wire.string, state: wire.enum(['working', 'answered', 'failed']), answer: wire.nullable(wire.string),
  subject: wire.nullable(wire.object({ kind: wire.enum(['workspace', 'project']), id: wire.string })),
  changes: wire.array(AssistantChangeCodec), agents: wire.array(AssistantAgentCodec),
});
export type AssistantAnswer = InputOf<typeof AssistantAnswerCodec>;
/** Asks the GitSpace assistant, as the caller: the assistant of Slack and Cmd+K, with the same tools. It makes the changes
 * it is asked for, within what the caller's connection may do. `thread` continues an earlier conversation; each person's
 * are their own. The call holds for a while and then answers `working`; the answer is written on. */
export const assistantAskContract = gitspaceRpc
  .procedure()
  .input(wire.object({ question: wire.string, thread: wire.optional(wire.nullable(wire.string)), projectId: wire.optional(wire.nullable(wire.string)) }))
  .output(AssistantAnswerCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Waits for the last question of `thread`: for its answer, then for the agents it set to work, until none works or a
 * person is next. The call holds for a while and then answers how things are; `state` and each agent's `working` say
 * whether to wait on. It changes nothing. */
export const assistantWaitContract = gitspaceRpc
  .procedure()
  .input(wire.object({ thread: wire.string }))
  .output(AssistantAnswerCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
const BrowseStepCodec = wire.object({ do: wire.enum(['open', 'click', 'fill', 'press', 'back']), url: wire.optional(wire.string), ref: wire.optional(wire.string), value: wire.optional(wire.string), key: wire.optional(wire.string) });
/** Uses a cloud browser of the caller's connection (`assistant-browser.ts`): does `steps` in order, then gives what the
 * page shows, from line `from`, and a picture of it (JPEG, base64). It stays open for five minutes. */
export const assistantBrowseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ steps: wire.array(BrowseStepCodec), from: wire.optional(wire.integer({ min: 0 })) }))
  .output(wire.object({ url: wire.string, title: wire.string, text: wire.string, picture: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The caller's own chat with GitSpace (`assistant-chat.ts`), for a signed-in browser of theirs and nobody else: its
 * newest exchanges, or those before (`before`), after (`after`) or around (`around`) one of them. */
export const readChatContract = gitspaceRpc.procedure()
  .input(wire.object({ before: wire.optional(wire.string), after: wire.optional(wire.string), around: wire.optional(wire.string) })).output(ChatPageCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** The exchanges whose question or answer has every word of `query`, newest first. */
export const searchChatContract = gitspaceRpc.procedure()
  .input(wire.object({ query: wire.string })).output(wire.array(ChatHitCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Asks GitSpace `question` in the caller's chat, `place` being open behind the dialog, and answers at once with the
 * exchange, whose answer `followChatContract` gives. `id` is the caller's: asked again with it, nothing is asked twice. */
export const askChatContract = gitspaceRpc.procedure()
  .input(wire.object({ id: wire.string, question: wire.string, place: wire.nullable(ChatPlaceCodec) })).output(ChatEntryCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** An exchange's answer as it is written, from its start, ending with the exchange. */
export const followChatContract = gitspaceRpc.procedure()
  .input(wire.object({ id: wire.string })).output(ChatEventCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).subscription();
/** Notes the workspace the caller started from an answer, which then points there. */
export const startedFromChatContract = gitspaceRpc.procedure()
  .input(wire.object({ id: wire.string, projectId: wire.string, workspaceId: wire.string })).output(ChatEntryCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Deletes one exchange for good; an answer still being written is stopped. */
export const deleteChatEntryContract = gitspaceRpc.procedure()
  .input(wire.object({ id: wire.string })).output(wire.object({}))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** Deletes the whole chat for good. */
export const clearChatContract = gitspaceRpc.procedure()
  .input(wire.object({})).output(wire.object({}))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

export const getComposioSetupContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(ComposioSetupViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

export const putComposioSetupContract = gitspaceRpc
  .procedure()
  .input(wire.object({ apiKey: wire.string }))
  .output(ComposioSetupViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const deleteComposioSetupContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(ComposioSetupViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const listComposioPluginCatalogContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(ComposioPluginCatalogViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** Starts connecting an app. `groups`: which kinds of its tools agents may use from the start; absent, all but the
 * destructive ones. */
export const authorizeComposioPluginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, toolkit: wire.string, label: wire.string, groups: wire.optional(ComposioToolGroupsCodec) }))
  .output(ComposioPluginAuthorizationViewCodec)
  .errors({ McpInvalid: rpcErrors.mcpInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Starts a fresh Composio authorization for a plugin's toolkit. The connection keeps its connected account until the
 * signed callback finds the new one active; a reconnect that never completes leaves the connection as it was. */
export const reconnectComposioPluginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string }))
  .output(ComposioPluginAuthorizationViewCodec)
  .errors({ McpNotFound: rpcErrors.mcpNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const refreshComposioPluginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string }))
  .output(McpConnectionViewCodec)
  .errors({ McpNotFound: rpcErrors.mcpNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const listComposioPluginToolsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string }))
  .output(wire.array(ComposioPluginToolViewCodec))
  .errors({ McpNotFound: rpcErrors.mcpNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

export const updateComposioPluginToolsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string, expectedRevision: wire.number, toolPolicy: ComposioToolPolicyCodec }))
  .output(McpConnectionViewCodec)
  .errors({ McpNotFound: rpcErrors.mcpNotFound, McpRevisionConflict: rpcErrors.mcpRevisionConflict, McpInvalid: rpcErrors.mcpInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const disconnectComposioPluginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: McpConnectionScopeCodec, connectionId: wire.string, expectedRevision: wire.number }))
  .output(wire.object({ connectionId: wire.string, deleted: wire.boolean }))
  .errors({ McpNotFound: rpcErrors.mcpNotFound, McpRevisionConflict: rpcErrors.mcpRevisionConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const BrowserRelayStatusCodec = wire.object({
  machineId: wire.string,
  state: wire.enum(['stopped', 'starting', 'waiting', 'connected', 'error']),
  installed: wire.boolean,
  connected: wire.optional(wire.boolean),
  pairingCode: wire.optional(wire.nullable(wire.string)),
  pairedKeyFingerprint: wire.optional(wire.nullable(wire.string)),
  extensionPath: wire.string,
  chromeExtensionPath: wire.string,
  owned: wire.boolean,
  endpoint: wire.string,
  browserName: wire.nullable(wire.string),
  browserVersion: wire.nullable(wire.string),
  message: wire.nullable(wire.string),
});
export type BrowserRelayStatus = InputOf<typeof BrowserRelayStatusCodec>;


/** A project's grants. One for the caller's own connection reads as they set it (`mcp.grants.own`). */
export const listProjectMcpGrantsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(wire.array(ProjectMcpGrantViewCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Where the caller's own connections are on in a project, as they set it there. One not listed follows the project's
 * grant of the same connection (`mcp.grants.list`), as people's own did before they could turn them on themselves. */
export const listOwnMcpGrantsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(wire.array(ProjectMcpGrantViewCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Turns a connection on or off in a project. `scope` `personal`: the caller's own, for the work it reaches as theirs;
 * anyone in the project may. `team`: the team's. Absent (a tab from before it): the caller's own if they have one by that
 * id, else the team's. */
export const putProjectMcpGrantContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, connectionId: wire.string, enabled: wire.boolean, projectSpaceEnabled: wire.boolean, workspacesEnabled: wire.boolean, expectedRevision: wire.number, confirmOffline: wire.optional(wire.boolean), scope: wire.optional(McpConnectionScopeCodec) }))
  .output(ProjectMcpGrantViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, McpNotFound: rpcErrors.mcpNotFound, McpRevisionConflict: rpcErrors.mcpRevisionConflict, McpHostOffline: rpcErrors.mcpHostOffline, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const deleteProjectMcpGrantContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, connectionId: wire.string, expectedRevision: wire.number }))
  .output(wire.object({ projectId: wire.string, connectionId: wire.string, deleted: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, McpNotFound: rpcErrors.mcpNotFound, McpRevisionConflict: rpcErrors.mcpRevisionConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The tools the project agent gets from the plugins on for it, asked of each now, or of the one `connectionId` names:
 * each tool's name and short description. `tool`: that one tool instead, its schemas included. */
export const discoverProjectMcpToolsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, requestId: wire.string, connectionId: wire.optional(wire.string), tool: wire.optional(wire.object({ connectionId: wire.string, name: wire.string })) }))
  .output(wire.array(DiscoveredMcpToolViewCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const createSandboxMachineContract = gitspaceRpc
  .procedure()
  .input(wire.object({ image: wire.optional(CloudImageSelectionCodec) }))
  .output(FleetMachineViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const listCloudImagesContract = gitspaceRpc.procedure().input(wire.object({})).output(wire.array(CloudImageStateCodec)).errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const getCloudImageDefaultContract = gitspaceRpc.procedure().input(wire.object({})).output(CloudImageChoiceCodec).errors({ OperationFailed: rpcErrors.operationFailed }).query();
export const setCloudImageDefaultContract = gitspaceRpc.procedure().input(wire.object({ selection: CloudImageSelectionCodec })).output(CloudImageChoiceCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const setCloudImageContract = gitspaceRpc.procedure().input(wire.object({ machineId: wire.string, operationId: wire.string, selection: CloudImageSelectionCodec })).output(CloudImageStateCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const retryCloudImageContract = gitspaceRpc.procedure().input(wire.object({ machineId: wire.string, operationId: wire.string })).output(CloudImageStateCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const cancelCloudImageContract = gitspaceRpc.procedure().input(wire.object({ machineId: wire.string, operationId: wire.string })).output(CloudImageStateCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
export const recoverCloudImageContract = gitspaceRpc.procedure().input(wire.object({ machineId: wire.string, operationId: wire.string, recoveryOperationId: wire.string, selection: CloudImageSelectionCodec, discardUncheckpointedCandidate: wire.optional(wire.boolean) })).output(CloudImageStateCodec).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();

export const setRuntimeSettingContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.number, path: wire.string, valueJson: wire.string }))
  .output(wire.object({ document: RuntimeConfigDocumentCodec, schema: wire.array(RuntimeSettingSchemaItemCodec), sync: SettingsSyncStateCodec }))
  .errors({ SettingsConflict: rpcErrors.settingsConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

const AccountRoleCodec = wire.enum(['owner', 'admin', 'member']);
/** The settings a tab shows; read again on each `settings` live notice. `user` is the requesting principal's own settings
 * (profile, Git author, defaults); `owner` is the profile of the account's Owner, whose principal is `accountId`, and its
 * `handle` is the account's handle. `teamName` is the team's name, null until somebody sets it (`team.name.set`) and
 * absent from workers before it. `runtime` is the account's; `git` is the team machines' SSH identity, its
 * `publicKey` null for a principal who doesn't manage team machines (`account.resources`). `principalId` is the
 * principal the requesting device acts as and `accountRole` its account role. `ai` is what the install's AI binding
 * offers GitSpace's Cloudflare services; it is absent while the binding has answered no listing, and every option is
 * offered then. Workers before `owner` send the Owner's settings as `user`; workers before principals send no
 * `accountId` or `principalId`; workers before roles send no `accountRole`; workers before `ai` send none. `joining`: the
 * requesting person is still on the pages after joining (`settings.joining`). */
export const settingsStateContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({
    user: UserSettingsViewCodec, runtime: RuntimeConfigDocumentCodec, git: wire.nullable(TeamGitIdentityViewCodec), inferenceRevision: wire.optional(wire.number),
    accountId: wire.optional(wire.string), principalId: wire.optional(wire.string), accountRole: wire.optional(AccountRoleCodec),
    owner: wire.optional(wire.object({ displayName: wire.string, handle: wire.nullable(wire.string) })), teamName: wire.optional(wire.nullable(wire.string)), ai: wire.optional(AiServicesCodec),
    joining: wire.optional(wire.boolean),
  }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

// ── Providers ──
export const ProviderAccountCodec = wire.object({
  id: wire.string,
  type: wire.enum(['oauth', 'api_key']),
  label: wire.string,
  email: wire.nullable(wire.string),
  disabled: wire.boolean,
  /** Inference skips this account until then (ISO time): a provider limit or failure cooldown, or a usage window that is used up. Null when it is usable now, or when it is out until it is signed in again (`outReason` set). */
  outUntil: wire.nullable(wire.string),
  /** Why it is skipped: until `outUntil`, or, with `outUntil` null, until it is signed in again (its provider refused its sign-in). */
  outReason: wire.nullable(wire.string),
});
export type ProviderAccount = InputOf<typeof ProviderAccountCodec>;
export const ProviderViewCodec = wire.object({
  id: wire.string,
  /** Canonical credential store shared by this provider's sign-in methods. */
  credentialProvider: wire.string,
  name: wire.string,
  available: wire.boolean,
  loginable: wire.boolean,
  supportsOAuth: wire.boolean,
  supportsApiKey: wire.boolean,
  authKind: wire.enum(['oauth', 'api_key', 'none']),
  hasAuth: wire.boolean,
  source: wire.nullable(wire.string),
  accounts: wire.array(ProviderAccountCodec),
  hasUsage: wire.boolean,
  /** GitSpace credits only (`gitspace`): whether this account's platform offers them, and if not, the sentence saying so. */
  credits: wire.optional(wire.object({ offered: wire.boolean, reason: wire.nullable(wire.string) })),
});
export type ProviderView = InputOf<typeof ProviderViewCodec>;
/** `confirm`: a sign-in that named an account row (`accountId` of the start) ended as another account, and nothing is
 * stored until `respond` answers its `promptId` with `confirm` or `cancel`. `signedInAs` and `account` are the labels
 * of the account that signed in and of the named row; `connected` is whether the one that signed in already has a row,
 * which `confirm` then refreshes instead of adding one. `message` on a finished sign-in says what such a `confirm` stored. */
export const ProviderLoginEventCodec = wire.union([
  wire.object({ type: wire.literal('auth'), url: wire.string, launchUrl: wire.nullable(wire.string), instructions: wire.nullable(wire.string) }),
  wire.object({ type: wire.literal('progress'), message: wire.string }),
  wire.object({ type: wire.literal('prompt'), promptId: wire.string, message: wire.string, placeholder: wire.nullable(wire.string) }),
  wire.object({ type: wire.literal('confirm'), promptId: wire.string, signedInAs: wire.string, account: wire.string, connected: wire.boolean }),
  wire.object({ type: wire.literal('done'), ok: wire.literal(true), provider: ProviderViewCodec, message: wire.optional(wire.string) }),
  wire.object({ type: wire.literal('done'), ok: wire.literal(false), error: wire.string }),
]);
export type ProviderLoginEvent = InputOf<typeof ProviderLoginEventCodec>;
export const ProviderUsageLimitCodec = wire.object({
  id: wire.string,
  label: wire.string,
  scope: wire.string,
  window: wire.nullable(wire.string),
  unit: wire.string,
  used: wire.nullable(wire.number),
  limit: wire.nullable(wire.number),
  remaining: wire.nullable(wire.number),
  remainingFraction: wire.nullable(wire.number),
  resetsAt: wire.nullable(wire.string),
  status: wire.nullable(wire.string),
});
export type ProviderUsageLimit = InputOf<typeof ProviderUsageLimitCodec>;
/** One account's usage read: `credentialId` is the account's `ProviderAccount.id`. */
export const ProviderUsageReportCodec = wire.object({
  credentialId: wire.string,
  provider: wire.string,
  account: wire.nullable(wire.string),
  fetchedAt: wire.string,
  limits: wire.array(ProviderUsageLimitCodec),
  notes: wire.array(wire.string),
});
export type ProviderUsageReport = InputOf<typeof ProviderUsageReportCodec>;
/** Every account that reports usage has a report or an error: why its read failed, as a sentence. */
export const ProviderUsageCodec = wire.object({
  generatedAt: wire.string,
  reports: wire.array(ProviderUsageReportCodec),
  errors: wire.array(wire.object({ credentialId: wire.string, provider: wire.string, account: wire.nullable(wire.string), message: wire.string })),
});
export type ProviderUsage = InputOf<typeof ProviderUsageCodec>;

export const listProvidersContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string }))
  .output(wire.object({ providers: wire.array(ProviderViewCodec) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** `accountId` (a `ProviderAccount.id`) names the account row being signed in again: a sign-in that ends as another
 * account then asks before storing anything (the `confirm` login event). */
export const startProviderLoginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, providerId: wire.string, accountId: wire.optional(wire.string) }))
  .output(wire.object({ flowId: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Sign-in events from index `after` on; read again on each `provider-login:<flowId>` live notice. */
export const providerLoginEventsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, flowId: wire.string, after: wire.integer({ min: 0 }) }))
  .output(wire.object({ events: wire.array(ProviderLoginEventCodec), done: wire.boolean }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const respondProviderLoginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, flowId: wire.string, promptId: wire.string, value: wire.string }))
  .output(wire.object({}))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const cancelProviderLoginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, flowId: wire.string }))
  .output(wire.object({}))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Signs out a whole provider: every active account of its credential store is disabled, none removed. */
export const logoutProviderContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, providerId: wire.string }))
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
const ProviderAccountInputCodec = wire.object({ profileId: wire.string, providerId: wire.string, credentialId: wire.string });
/** Stops inference from using one account; its credential is kept so it can be enabled again. */
export const disableProviderAccountContract = gitspaceRpc
  .procedure()
  .input(ProviderAccountInputCodec)
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Lets inference use a disabled account again, under the same account id. */
export const enableProviderAccountContract = gitspaceRpc
  .procedure()
  .input(ProviderAccountInputCodec)
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Deletes one account's credential permanently; signing in again creates a new account. */
export const removeProviderAccountContract = gitspaceRpc
  .procedure()
  .input(ProviderAccountInputCodec)
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** A key or sign-in the team gave GitSpace for a model provider, once however many profiles keep a copy of it
 * (`places`; `profileName` null: a profile that was deleted, whose copy is turned off but stored). `id` names it while it
 * is stored. `ending`: a key's last characters, null where it has too few to show any. `account`: who a sign-in or a
 * service account is. */
export const TeamKeyCodec = wire.object({
  id: wire.string, providerId: wire.string, type: wire.enum(['oauth', 'api_key']), ending: wire.nullable(wire.string), account: wire.nullable(wire.string),
  places: wire.array(wire.object({ profileId: wire.string, profileName: wire.nullable(wire.string), on: wire.boolean, changedAt: wire.string })),
});
export type TeamKey = InputOf<typeof TeamKeyCodec>;
const TeamKeysCodec = wire.object({ keys: wire.array(TeamKeyCodec) });
/** Every key and sign-in of the team's that is stored, without its value. A person's own, and GitSpace credits, which have
 * no key, are not among them. */
export const listTeamKeysContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(TeamKeysCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Writes `key` over a key in every profile that has it, where it stays on or off as it was. */
export const replaceTeamKeyContract = gitspaceRpc
  .procedure()
  .input(wire.object({ id: wire.string, key: wire.string }))
  .output(TeamKeysCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Deletes a key or sign-in from every profile that has it. Its provider knows it still: it ends there. */
export const removeTeamKeyContract = gitspaceRpc
  .procedure()
  .input(wire.object({ id: wire.string }))
  .output(TeamKeysCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Adds the GitSpace credits account (provider `gitspace`) to a team profile: the account pays, so a person's own
 * credential store (`personal:<principalId>`) refuses it, as does an account whose platform offers no credits. */
export const enableProviderCreditsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string }))
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** The account's GitSpace credits as its platform keeps them: balance, allowance, caps and recent spend. `view` is null
 * and `reason` says why when the platform offers no credits. */
export const creditsViewContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ offered: wire.boolean, reason: wire.nullable(wire.string), view: wire.nullable(runtimeWire(CreditsViewSchema, 'gitspace/credits-view/v1')) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const setProviderApiKeyContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, providerId: wire.string, key: wire.string }))
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const providerUsageContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, providerId: wire.nullable(wire.string), refresh: wire.boolean }))
  .output(ProviderUsageCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** The caller's own provider accounts (`personal.providers.*`): the same views and sign-in flows as a profile's, kept
 * under the caller's principal. No one else lists or changes them, Owners included. A profile pays with them, of the
 * kinds its `providers.personal` allows, while the caller holds the workspace or starts its turn. */
export const listPersonalProvidersContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ providers: wire.array(ProviderViewCodec) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const startPersonalProviderLoginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ providerId: wire.string, accountId: wire.optional(wire.string) }))
  .output(wire.object({ flowId: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const personalProviderLoginEventsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ flowId: wire.string, after: wire.integer({ min: 0 }) }))
  .output(wire.object({ events: wire.array(ProviderLoginEventCodec), done: wire.boolean }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const respondPersonalProviderLoginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ flowId: wire.string, promptId: wire.string, value: wire.string }))
  .output(wire.object({}))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const cancelPersonalProviderLoginContract = gitspaceRpc
  .procedure()
  .input(wire.object({ flowId: wire.string }))
  .output(wire.object({}))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
const PersonalProviderAccountInputCodec = wire.object({ providerId: wire.string, credentialId: wire.string });
export const disablePersonalProviderAccountContract = gitspaceRpc
  .procedure()
  .input(PersonalProviderAccountInputCodec)
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const enablePersonalProviderAccountContract = gitspaceRpc
  .procedure()
  .input(PersonalProviderAccountInputCodec)
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const removePersonalProviderAccountContract = gitspaceRpc
  .procedure()
  .input(PersonalProviderAccountInputCodec)
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const setPersonalProviderApiKeyContract = gitspaceRpc
  .procedure()
  .input(wire.object({ providerId: wire.string, key: wire.string }))
  .output(wire.object({ provider: ProviderViewCodec }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const personalProviderUsageContract = gitspaceRpc
  .procedure()
  .input(wire.object({ providerId: wire.nullable(wire.string), refresh: wire.boolean }))
  .output(ProviderUsageCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** One row of what the account's Services spent (`service_usage`, docs/GHOSTS-DESIGN.md §8): a UTC day, the service
 * (`ghost` a ghost's answers, `decision` the Decisions service's, `assistant` the GitSpace assistant's), the model, the
 * workspace whose agent spent it ('' for the account's own: a person's ghost, a decision outside a workspace, the
 * assistant) and what it spent. Counts only, never text. */
export const ServiceUsageRowCodec = wire.object({
  day: wire.string, service: wire.enum(['ghost', 'decision', 'assistant']), model: wire.string, workspaceId: wire.string,
  requests: wire.integer({ min: 0 }), input: wire.integer({ min: 0 }), output: wire.integer({ min: 0 }), costUsd: wire.number,
});
export type ServiceUsageRow = InputOf<typeof ServiceUsageRowCodec>;
/** What paid for a profile's model requests (`credential_spend`, TEAMS-DESIGN §7): a UTC day, the payer (`principalId`,
 * the person whose own accounts paid; null for the profile's), the model, who started the turns (`actorId`, `system`
 * for turns no one started) in which `projectId`'s `workspaceId`, and what it spent. Counts only, never text. The
 * starter, project and workspace are null for spending recorded before GitSpace kept them or outside a workspace turn,
 * and absent from a worker on the release before them. `others` marks what a Member reads in place of rows naming other
 * people (TEAMS-DESIGN §4): their spending summed per day and model, without payer, starter, project or workspace. */
export const CredentialSpendRowCodec = wire.object({
  day: wire.string, principalId: wire.nullable(wire.string), model: wire.string,
  actorId: wire.optional(wire.nullable(wire.string)), projectId: wire.optional(wire.nullable(wire.string)), workspaceId: wire.optional(wire.nullable(wire.string)),
  requests: wire.integer({ min: 0 }), input: wire.integer({ min: 0 }), output: wire.integer({ min: 0 }), costUsd: wire.number,
  others: wire.optional(wire.literal(true)),
});
export type CredentialSpendRow = InputOf<typeof CredentialSpendRowCodec>;
/** One profile's Service usage and what paid for its model requests (`payers`) over the last `days` UTC days, newest day
 * first. `payers` is absent from a worker on the release before it. */
export const serviceUsageContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, days: wire.integer({ min: 1, max: 90 }) }))
  .output(wire.object({ rows: wire.array(ServiceUsageRowCodec), payers: wire.optional(wire.array(CredentialSpendRowCodec)) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** `unavailable`: no account of the profile can serve the model now: when the soonest can again (ISO), and why. It may
 * be absent: a credential vault still on the release before it (while a release rolls out) does not send it. */
export const AvailableModelCodec = wire.object({ provider: wire.string, id: wire.string, name: wire.string, contextWindow: wire.nullable(wire.number), images: wire.boolean, unavailable: wire.optional(wire.nullable(wire.object({ until: wire.string, reason: wire.string }))) });
export type AvailableModel = InputOf<typeof AvailableModelCodec>;
/** Models the machine can run right now (authenticated providers only). */
export const DeviceViewCodec = wire.object({
  deviceId: wire.string,
  /** The person or bot the device acts as. `devices.list` returns every person's devices to an Owner or Admin and
   * only the caller's own to anyone else, so each page picks whose it shows by this. */
  principalId: wire.string,
  kind: wire.enum(['browser', 'client']),
  label: wire.string,
  scope: wire.string,
  capabilities: wire.array(wire.string),
  boundAt: wire.string,
  expiresAt: wire.nullable(wire.string),
  revokedAt: wire.nullable(wire.string),
  /** Verifies right now: not revoked, not expired, issuer chain intact. */
  active: wire.boolean,
  /** True when this row is the device making the request. */
  current: wire.boolean,
  /** When a legacy API client is revoked (TEAMS-DESIGN §10: bots replaced API clients); null for any other device and
   * once it is revoked. */
  revokesAt: wire.nullable(wire.string),
});
export type DeviceView = InputOf<typeof DeviceViewCodec>;
export const listDevicesContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(DeviceViewCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const revokeDeviceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ deviceId: wire.string }))
  .output(wire.object({ deviceId: wire.string, revokedAt: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Why a bot is blocked: its sponsor `left` the team or `lost Admin`. */
export const BotBlockReasonCodec = wire.enum(['left', 'lost Admin']);
/** A bot's own facts (TEAMS-DESIGN §10): its handle (`release-bot`), what it is for, and its sponsor, null while its
 * sign-ins are blocked. `blocked`: since when (`at`), whose leaving blocked it and why, and when its sign-ins expire
 * (30 days after `at`); null while it has a sponsor. */
export const PersonBotCodec = wire.object({
  handle: wire.string,
  description: wire.string,
  sponsor: wire.nullable(wire.object({ principalId: wire.string, name: wire.string })),
  blocked: wire.nullable(wire.object({ formerSponsor: wire.object({ principalId: wire.string, name: wire.string }), reason: BotBlockReasonCodec, at: wire.string, expiresAt: wire.string })),
});
/** A person or a bot of the account (TEAMS-DESIGN §3, §10). `email`: null for the owner, who has none until they add
 * one, and for a bot. `passkeys`: their active passkeys, and `lastPasskeyUse` when one last confirmed anything; a bot
 * has none. `bot`: a bot's facts, null for a person. */
export const PersonViewCodec = wire.object({
  principalId: wire.string,
  kind: wire.enum(['person', 'bot']),
  displayName: wire.nullable(wire.string),
  email: wire.nullable(wire.string),
  accountRole: AccountRoleCodec,
  status: wire.enum(['invited', 'active', 'removed']),
  createdAt: wire.string,
  passkeys: wire.integer({ min: 0 }),
  lastPasskeyUse: wire.nullable(wire.string),
  bot: wire.nullable(PersonBotCodec),
  /** How they joined, when it was with GitHub; absent for anyone else, and from a worker on the release before it. */
  github: wire.optional(GitHubJoinerCodec),
  /** Their login on GitHub, when they signed in there: read by Owners and Admins. */
  provenGithub: wire.optional(wire.string),
});
export type PersonView = InputOf<typeof PersonViewCodec>;
/** One project a person is in, with their project role there. */
export const PersonProjectCodec = wire.object({ projectId: wire.string, project: wire.string, roleId: wire.string, role: wire.string, joinedVia: wire.enum(['direct', 'join']), source: wire.optional(RoleSourceCodec) });
export const listPeopleContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(PersonViewCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** A person and the projects they are in that the caller sees. A Member reads only themself. `keptOut`: for somebody who
 * joined with GitHub, the projects a person (`by`, a principal id) took them out of, so GitHub doesn't put them back. */
export const getPersonContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string }))
  .output(wire.object({ person: PersonViewCodec, projects: wire.array(PersonProjectCodec), keptOut: wire.optional(wire.array(wire.object({ projectId: wire.string, project: wire.string, by: wire.string }))) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** A promotion, and any Owner's change, takes a passkey step-up (`team.account-role.set`, targets: the principal id
 * and the new role) in the request's `x-gitspace-step-up` header. A demotion to Member of someone who sponsors bots
 * hands each bot to the Owner or Admin `handBotsTo` names for it, or blocks it (`block`, or not named). */
export const setPersonAccountRoleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, accountRole: AccountRoleCodec, handBotsTo: wire.optional(wire.record(wire.string)) }))
  .output(PersonViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Revokes the person's devices and passkeys and cancels their pending invitations; their row stays, so history keeps
 * their name. Removing an Owner takes a `team.person.remove` step-up naming them. Each bot they sponsor goes to the
 * Owner or Admin `handBotsTo` names for it, or is blocked (`block`, or not named): its sign-ins are kept and refused.
 * Their automations pause, their handles, shares, plugin sign-ins and paired Chromes end, and what they leave is listed
 * (`people.left.list`). `stopAgents` false lets the turns their agents are in finish. The account on GitHub they joined
 * or signed in with can't join again; `githubLogin` names it when GitSpace knows none (`PersonView.provenGithub`), and is
 * refused, with nothing changed, when nobody on GitHub has it. */
export const removePersonContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, handBotsTo: wire.optional(wire.record(wire.string)), stopAgents: wire.optional(wire.boolean), githubLogin: wire.optional(wire.string) }))
  .output(wire.object({ principalId: wire.string, revokedDevices: wire.integer({ min: 0 }), revokedPasskeys: wire.integer({ min: 0 }) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Everyone who left with something still to sort out or stored, the latest first, and what each left. */
export const listLeftContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(LeftBehindCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Leaves the workspaces someone was driving free to take: they are off the list of what the person left. */
export const leaveLeftWorkspacesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string }))
  .output(wire.object({ principalId: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Deletes the scripts, skills and secrets of someone who left, for good: they don't come back with the person. */
export const deleteLeftStoredContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string }))
  .output(wire.object({ principalId: wire.string, deleted: wire.integer({ min: 0 }) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** A link that signs a person of the team who has no passkey left in on one browser, once, within a day
 * (`SIGN_IN_LINK_TTL_MS`), so they can add a new passkey. For Owners. `invite`: a browser invitation the caller's browser
 * signed, as for `invites.create`; it takes a `team.sign-in-link.create` step-up naming the person and its invite id. After
 * somebody else ended their last passkey it takes another Owner or the recovery key for a while (`SignInLinkWaitCodec`).
 * A new link ends the one before, and so does a passkey added meanwhile. Every Owner and the person get a notice when it is
 * made and when it is used; the audit log names who made it, for the browser that joined by it too. */
export const createSignInLinkContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, invite: wire.string }))
  .output(wire.object({ principalId: wire.string, link: wire.string, expiresAt: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Cuts off everything named, of one person, in one step: a device they lost. Anyone cuts off their own; another person's
 * takes Manage the team, and an Owner's an Owner. Takes a `team.device.lost` step-up naming the person and
 * `cutOffDigest`. The browser asking is never cut off. `passkeysLeft`: how many passkeys they still have. */
export const cutOffContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, ...CutOffFields }))
  .output(wire.object({ principalId: wire.string, passkeysLeft: wire.integer({ min: 0 }), failed: wire.array(wire.string) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Disconnects at once what comes into GitSpace over MCP (`apps`) and what GitSpace signs in to (`plugins`): each has to be
 * connected, or signed in to, again. With `everyone`, the team's plugins and those and the apps of all the people on it
 * (Manage the team), and with `bots` its bots' too; else the caller's own. A plugin stays where it is. `off`: the names of
 * plugins that use a stored key and not a sign-in, which are turned off; `failed`: of those turned off because Composio
 * didn't end their sign-in. What is somebody's whose things the caller may not revoke, an Owner's for an Admin, stays:
 * `kept` names those people. */
export const disconnectAppsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ everyone: wire.boolean, apps: wire.boolean, plugins: wire.boolean, bots: wire.boolean }))
  .output(wire.object({ apps: wire.integer({ min: 0 }), plugins: wire.integer({ min: 0 }), off: wire.array(wire.string), failed: wire.array(wire.string), kept: wire.array(wire.string) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Who joined, left or changed projects by GitHub since the caller last said Got it, newest first. */
export const listTeamNewsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(TeamNewsCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Got it: the caller's own copies of the news in `ids` go. */
export const clearTeamNewsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ids: wire.array(wire.integer({ min: 1 })) }))
  .output(wire.object({ cleared: wire.integer({ min: 0 }) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Leaves a project whose only Lead left to the Owners: it is off the list of what the person left. */
export const leaveLeftProjectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, projectId: wire.string }))
  .output(wire.object({ principalId: wire.string, projectId: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** A person's presence as the caller may see it (TEAMS-DESIGN question 22): online while a tab of theirs holds the
 * account directory socket open. To the person themself and to anyone sharing a project with them (Owners are in every
 * project) it is full: since when, the workspace their newest tab reports (only one in a project the caller sees),
 * and when a tab of theirs last connected. To anyone else it is `limited`: online or offline only. */
export const PersonPresenceCodec = wire.object({
  principalId: wire.string,
  online: wire.boolean,
  limited: wire.boolean,
  since: wire.nullable(wire.string),
  where: wire.nullable(wire.object({ projectId: wire.string, workspaceId: wire.string })),
  lastSeen: wire.nullable(wire.string),
});
export type PersonPresence = InputOf<typeof PersonPresenceCodec>;
export const listPresenceContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(PersonPresenceCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
const PersonCredentialKindCodec = wire.enum(['device', 'passkey', 'mcp-client', 'plugin']);
/** Somebody else ended a person's last passkey: until `until`, a sign-in link for them takes one of `owners`, each another
 * Owner than `endedBy`, or the recovery key's confirmation. `owners` is empty while nobody counts as a second person: they
 * and `endedBy` need to have had their team roles for `SIGN_IN_LINK_WAIT_MS`. `endedBy`: null when it wasn't recorded. */
export const SignInLinkWaitCodec = wire.object({
  until: wire.string,
  endedBy: wire.nullable(wire.object({ principalId: wire.string, name: wire.string })),
  owners: wire.array(wire.object({ principalId: wire.string, name: wire.string })),
});
export type SignInLinkWait = InputOf<typeof SignInLinkWaitCodec>;
/** What a person has connected, each revocable from their page. `devices`: their active browsers and other device
 * grants, `lastUsed` when a tab of theirs last connected, `current` for the device asking. `mcpClients`: their MCP
 * connections (`oauth` when the client signed in through OAuth; `projectIds` its slice, null for the whole account).
 * `pluginSignIns`: their Composio plugins, and plugins holding an OAuth sign-in. `signInLinkWait`: why a sign-in link for
 * them has to wait, null when it doesn't; only when asked for. */
export const PersonConnectionsCodec = wire.object({
  devices: wire.array(wire.object({ deviceId: wire.string, kind: wire.enum(['browser', 'client']), label: wire.string, boundAt: wire.string, lastUsed: wire.nullable(wire.string), current: wire.boolean })),
  passkeys: wire.array(wire.object({ credentialId: wire.string, label: wire.string, createdAt: wire.string, lastUsedAt: wire.nullable(wire.string) })),
  mcpClients: wire.array(wire.object({ connectionId: wire.string, label: wire.string, capabilities: wire.array(wire.string), projectIds: wire.nullable(wire.array(wire.string)), createdAt: wire.string, expiresAt: wire.nullable(wire.string), oauth: wire.boolean })),
  pluginSignIns: wire.array(wire.object({ connectionId: wire.string, label: wire.string, via: wire.enum(['composio', 'oauth']), status: wire.string })),
  signInLinkWait: wire.optional(wire.nullable(SignInLinkWaitCodec)),
});
export type PersonConnections = InputOf<typeof PersonConnectionsCodec>;
/** Anyone reads their own; another person's takes Manage the team. `signInLink` asks for `signInLinkWait` too, which pages
 * and clients of the releases before it don't know. */
export const getPersonConnectionsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, signInLink: wire.optional(wire.boolean) }))
  .output(PersonConnectionsCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Revokes one thing a person connected: a device grant, a passkey, an MCP connection (its client grant too) or a plugin
 * sign-in (a Composio plugin is disconnected; an OAuth plugin forgets its sign-in). Anyone revokes their own; another
 * person's takes Manage the team, and an Owner's an Owner. A device or passkey takes a `team.credential.revoke` step-up
 * (targets: the principal id, the kind, the id). The device asking is never revoked here. Each revocation appends to
 * the account audit and leaves the person a notice. */
export const revokePersonCredentialContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, kind: PersonCredentialKindCodec, id: wire.string }))
  .output(wire.object({ kind: PersonCredentialKindCodec, id: wire.string, revokedAt: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** What was done to the caller or asked of them, newest first. `actor`: who did it, by name, else email.
 * `credential.revoked`: something they connected was revoked. `handle.requested`: the actor asked them, a holder, for a
 * workspace's handle. `handle.request-accepted`: the actor gave them the handle they asked for (`mode`).
 * `handle.request-declined`: the actor declined their request. `handle.taken-over`: the actor took over a workspace the
 * caller held. `handle.assigned`: the actor gave the caller a workspace's handle. `handle.released`: the actor let go of
 * the caller's handle of a workspace for them. `note.dismissed`: the actor, a holder, dismissed the caller's note
 * (`excerpt`: its start). `note.answered`: the workspace's agent answered the caller's note `noteId`, which the actor, a
 * holder, sent on. `provider.signin-refused`: a provider refused the sign-in of their own account, which pays for
 * no request until they sign it in again. `bot.sponsored`: the actor made the caller the sponsor of a bot, at its
 * creation or by reassigning it. */
const noticeBase = { id: wire.integer({ min: 1 }), at: wire.string, actor: wire.string };
const noticeWorkspace = wire.object({ workspaceId: wire.string, name: wire.string, projectId: wire.string });
export const PrincipalNoticeCodec = wire.union([
  wire.object({ ...noticeBase, kind: wire.literal('credential.revoked'), credential: wire.object({ kind: PersonCredentialKindCodec, label: wire.string }) }),
  wire.object({ ...noticeBase, kind: wire.literal('provider.signin-refused'), account: wire.object({ provider: wire.string, label: wire.string }) }),
  wire.object({ ...noticeBase, kind: wire.literal('handle.requested'), workspace: noticeWorkspace, note: wire.string }),
  wire.object({ ...noticeBase, kind: wire.literal('handle.request-accepted'), workspace: noticeWorkspace, mode: wire.enum(['add', 'hand-over']) }),
  wire.object({ ...noticeBase, kind: wire.literal('handle.request-declined'), workspace: noticeWorkspace }),
  wire.object({ ...noticeBase, kind: wire.literal('handle.taken-over'), workspace: noticeWorkspace }),
  wire.object({ ...noticeBase, kind: wire.literal('handle.assigned'), workspace: noticeWorkspace }),
  wire.object({ ...noticeBase, kind: wire.literal('handle.released'), workspace: noticeWorkspace }),
  wire.object({ ...noticeBase, kind: wire.literal('note.dismissed'), workspace: noticeWorkspace, excerpt: wire.string }),
  wire.object({ ...noticeBase, kind: wire.literal('note.answered'), workspace: noticeWorkspace, excerpt: wire.string, noteId: wire.string }),
  wire.object({ ...noticeBase, kind: wire.literal('bot.sponsored'), bot: wire.object({ principalId: wire.string, name: wire.string, handle: wire.string }) }),
  /** The reader's machine profile proposal was declined: the profile's `name` and the `reason`. */
  wire.object({ ...noticeBase, kind: wire.literal('machine-profile.declined'), profile: wire.object({ name: wire.string, reason: wire.string }) }),
  /** To each Owner and Admin, once: the release that gave each paired Chrome an owner unpaired the `count` Chromes paired
   * before it, so everyone pairs theirs again. */
  wire.object({ ...noticeBase, kind: wire.literal('chromes.unpaired'), count: wire.integer({ min: 1 }) }),
  /** The actor, an Owner or Admin, unpaired the reader's own Chrome `name`. */
  wire.object({ ...noticeBase, kind: wire.literal('chrome.unpaired'), name: wire.string }),
  /** To each Owner and to `person` themself (`yours`): the actor made a sign-in link for them, or `browser` signed in as
   * them with it. */
  wire.object({ ...noticeBase, kind: wire.literal('sign-in-link.made'), person: wire.object({ principalId: wire.string, name: wire.string }), yours: wire.boolean }),
  wire.object({ ...noticeBase, kind: wire.literal('sign-in-link.used'), person: wire.object({ principalId: wire.string, name: wire.string }), yours: wire.boolean, browser: wire.string }),
  /** The actor asks the reader to finish what somebody new must do. */
  wire.object({ ...noticeBase, kind: wire.literal('onboarding.reminded') }),
  /** To each Owner and Admin: the actor has no provider account of their own and asks for one for the team. */
  wire.object({ ...noticeBase, kind: wire.literal('inference.asked') }),
]);
export type PrincipalNotice = InputOf<typeof PrincipalNoticeCodec>;
/** `signInLinks` asks for the `sign-in-link.*` notices too, and `onboarding` for `onboarding.reminded` and
 * `inference.asked`: pages and clients of the releases before them can't read a
 * list that holds one, and get the others. */
export const listPrincipalNoticesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ signInLinks: wire.optional(wire.boolean), onboarding: wire.optional(wire.boolean) }))
  .output(wire.array(PrincipalNoticeCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const listPersonalStarsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ workspaceIds: wire.array(wire.string) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const setPersonalStarContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, starred: wire.boolean }))
  .output(wire.object({ workspaceIds: wire.array(wire.string) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** One open Needs-you row that no workspace owns (TEAMS-DESIGN §4), shown to the people it is for when read. `since`: when
 * it opened; `updatedAt`: its latest raise; `count`: how many times it was raised while open. `automation`: an
 * automation's runs are failing; `runId` and `outcome` are the latest failed run's; `enabledBy` is who last enabled,
 * approved or changed it, null for an automation saved before GitSpace recorded who. It is for the Owners, the Admins,
 * the project's Leads and that person, and resolves when a later run of the automation finishes. `bot`: a bot is
 * blocked because its sponsor left or lost Admin; `stage` is `expiring` from 23 days after `blockedAt` and `expired`
 * from `expiresAt`, when its sign-ins were revoked. It is for the Owners and Admins, and resolves when one takes it over.
 * `api-clients`: the account's working legacy API clients, each with the person it acts as, are revoked at `revokesAt`,
 * 30 days after the account first ran the release that stopped minting them; raised at 23 days for the Owners and
 * Admins, and resolved when none is left. `slack-update`: the team's Slack app was installed from an older manifest
 * and its install lacks the assistant's `scopes`; for the Owners and Admins, resolved when a reinstall grants them.
 * `environment`: project `projectId`'s Environment proposal, revision `n`, is open; `by` proposed it against revision
 * `baseN` (null: none was saved), and it changes `sections`. It is for the project's Leads and the Owners and Admins,
 * and resolves when it is approved or declined, or the project is deleted. */
export const NeedsYouItemCodec = wire.union([
  wire.object({
    id: wire.string, kind: wire.literal('automation'), projectId: wire.string, since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    automation: wire.object({ automationId: wire.string, name: wire.string, runId: wire.string, outcome: wire.string, enabledBy: wire.nullable(wire.object({ principalId: wire.string, name: wire.string })) }),
  }),
  wire.object({
    id: wire.string, kind: wire.literal('bot'), since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    bot: wire.object({
      principalId: wire.string, name: wire.string, formerSponsor: wire.object({ principalId: wire.string, name: wire.string }), reason: BotBlockReasonCodec,
      blockedAt: wire.string, expiresAt: wire.string, stage: wire.enum(['blocked', 'expiring', 'expired']),
    }),
  }),
  wire.object({
    id: wire.string, kind: wire.literal('api-clients'), since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    apiClients: wire.object({
      revokesAt: wire.string,
      clients: wire.array(wire.object({ deviceId: wire.string, label: wire.string, holder: wire.object({ principalId: wire.string, name: wire.string }) })),
    }),
  }),
  wire.object({
    id: wire.string, kind: wire.literal('slack-update'), since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    slackUpdate: wire.object({ scopes: wire.array(wire.string) }),
  }),
  wire.object({
    id: wire.string, kind: wire.literal('environment'), projectId: wire.string, since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    environment: wire.object({ n: wire.integer({ min: 1 }), baseN: wire.nullable(wire.integer({ min: 1 })), summary: wire.string, by: wire.object({ principalId: wire.string, name: wire.string }), sections: wire.array(wire.string) }),
  }),
  /** A script version waiting for approval, shown to whoever could approve it for its requested `scope` now, and to
   * those it was forwarded to (`forwarded`), with `refusal` when they no longer could. */
  wire.object({
    id: wire.string, kind: wire.literal('script'), projectId: wire.string, since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    script: wire.object({
      scriptId: wire.string, n: wire.integer({ min: 1 }), name: wire.string, description: wire.string, scope: wire.enum(['personal', 'project', 'team']),
      workspaceId: wire.nullable(wire.string), by: wire.object({ principalId: wire.string, name: wire.string }), forwarded: wire.boolean, refusal: wire.nullable(wire.string),
    }),
  }),
  /** A Lead's machine profile proposal is open: a new profile (`profileId` null) or a new version of one against
   * version `base`. For the Owners and Admins, resolved when one approves or declines it, or the profile is removed. */
  wire.object({
    id: wire.string, kind: wire.literal('machine-profile'), since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    proposal: wire.object({ proposalId: wire.string, profileId: wire.nullable(wire.string), name: wire.string, base: wire.nullable(wire.integer({ min: 1 })), note: wire.string, by: wire.object({ principalId: wire.string, name: wire.string }) }),
  }),
  /** A profile a project needs waits for the viewer's decision on their machine `machineId` (Q-F2): version `n`
   * (`hash`) of `name`, raised when a workspace first placed or ran setup there. For the machine's owner only,
   * resolved when someone decides there or the profile or machine is removed. */
  wire.object({
    id: wire.string, kind: wire.literal('profile-machine'), since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    profileMachine: wire.object({ machineId: wire.string, machine: wire.string, profileId: wire.string, name: wire.string, n: wire.integer({ min: 1 }), hash: wire.string }),
  }),
  /** An approved script's run asks the viewer (ENVIRONMENT-DESIGN §5): prompt `prompt` (its `label` and `kind`) of
   * `script` v`n`, run `runId`, step `step`, in workspace `workspace`, answered on its secure-input page `url` until
   * `expiresAt`. For the workspace's holders (a bot's sponsor in its place) or the project's members, as the prompt
   * says; resolved when it is answered, declined or expires, or the run ends. */
  wire.object({
    id: wire.string, kind: wire.literal('script-prompt'), projectId: wire.string, since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    scriptPrompt: wire.object({
      runId: wire.string, step: wire.integer({ min: 0 }), script: wire.string, n: wire.integer({ min: 1 }), prompt: wire.string, label: wire.string,
      kind: wire.enum(['code', 'password', 'choice', 'link']), workspaceId: wire.string, workspace: wire.string, url: wire.string, expiresAt: wire.string,
    }),
  }),
  /** A bot the viewer sponsors asks to use its own secret `name` once (TEAMS-DESIGN §10): request `requestId`, in
   * workspace `workspace` (null id: the project space), for `use` (a command, an approved script run or an MCP
   * binding), until `expiresAt`. For the sponsor only; resolved when they decide, or read after it expired. Never the
   * value. */
  wire.object({
    id: wire.string, kind: wire.literal('bot-secret'), projectId: wire.string, since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    botSecret: wire.object({
      requestId: wire.string, bot: wire.object({ principalId: wire.string, name: wire.string }), name: wire.string,
      workspaceId: wire.nullable(wire.string), workspace: wire.string, use: wire.object({ kind: wire.enum(['command', 'script', 'connection']), label: wire.string }), expiresAt: wire.string,
    }),
  }),
  /** A program in workspace `workspace` waits until `expiresAt` for `person` to open a page (`sign-ins.ts` in
   * account-worker): one an agent ran in `conversationId`, or in `terminal`. `signsIn`: the page's link says that it
   * answers the program, which a page to look at or to enter a code on doesn't. `ask`, for that person alone: the
   * sign-in, the page's site, how the page answers the program (`way`: by an address the browser comes back to, by a
   * form, or not through the browser), the program's name as it gives it, the agent's command and its words just before
   * (null in a terminal), and whether they opened the page. For everybody in the project; resolved when they answer or
   * decline, or the command ends. */
  wire.object({
    id: wire.string, kind: wire.literal('sign-in'), projectId: wire.string, since: wire.string, updatedAt: wire.string, count: wire.integer({ min: 1 }),
    signIn: wire.object({
      person: wire.object({ principalId: wire.string, name: wire.string }), workspaceId: wire.string, workspace: wire.string, machine: wire.string,
      conversationId: wire.nullable(wire.string), terminal: wire.nullable(wire.string), expiresAt: wire.string, signsIn: wire.boolean,
      ask: wire.nullable(wire.object({
        id: wire.string, site: wire.string, way: wire.enum(['address', 'form', 'none']), program: wire.nullable(wire.string), command: wire.nullable(wire.string), why: wire.nullable(wire.string), opened: wire.boolean,
      })),
    }),
  }),
]);
export type NeedsYouItem = InputOf<typeof NeedsYouItemCodec>;
/** The caller's Needs-you rows, oldest first, and their notices not yet cleared, newest first. Who a row is for is
 * read against the account's roles and the project's Leads now, so a new Lead sees open rows and a demoted Admin stops.
 * `settings`: what waits for them in Settings (`SettingsNeedCodec`), rows of `items` that are fixed there included.
 * `unread`: the parts of `settings` that could not be read just now. `signInLinks` as for `people.notices`; `signIns`:
 * also the `sign-in` rows, which a reader from before them can't read. */
export const listNeedsYouContract = gitspaceRpc
  .procedure()
  .input(wire.object({ signInLinks: wire.optional(wire.boolean), signIns: wire.optional(wire.boolean), onboarding: wire.optional(wire.boolean) }))
  .output(wire.object({ items: wire.array(NeedsYouItemCodec), notices: wire.array(PrincipalNoticeCodec), settings: wire.array(SettingsNeedCodec), unread: wire.array(wire.enum(NEED_PARTS)) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Clears the caller's own notices ("Got it"): they leave the Inbox and stay on the People page. Returns how many were
 * cleared; ids not the caller's, or cleared already, are skipped. */
export const clearNeedsYouNoticesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ noticeIds: wire.array(wire.integer({ min: 1 })) }))
  .output(wire.object({ cleared: wire.integer({ min: 0 }) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/**
 * What the caller's list of waiting workspaces shows beside the board. `requests`: open requests for the handle of a
 * workspace they hold, or a bot they sponsor holds, oldest first; one past `expiresAt` has lapsed, which no notice says.
 * `later`: the workspaces they put off at `at`, each until the time `until` (null: no time) or until its board row's
 * `since` is no longer this `since`, whichever comes first. Only in projects they see. Read again on the live notice
 * `waits`; it reads the project index alone, so it is not part of `needsYou.list`.
 */
export const WorkspaceWaitsCodec = wire.object({
  requests: wire.array(wire.object({ requestId: wire.string, workspaceId: wire.string, projectId: wire.string, requester: wire.object({ principalId: wire.string, name: wire.string }), note: wire.string, createdAt: wire.string, expiresAt: wire.string })),
  later: wire.array(wire.object({ workspaceId: wire.string, until: wire.nullable(wire.string), since: wire.nullable(wire.string), at: wire.string })),
});
export type WorkspaceWaits = InputOf<typeof WorkspaceWaitsCodec>;
export const readWorkspaceWaitsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(WorkspaceWaitsCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Puts a workspace off in the caller's own list (`WorkspaceWaitsCodec`), or brings it back (`later` null). */
export const putOffWorkspaceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, later: wire.nullable(wire.object({ until: wire.nullable(wire.string), since: wire.nullable(wire.string) })) }))
  .output(WorkspaceWaitsCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** The kinds of open item a board row waits on (`WaitingItemSchema`). */
const BOARD_WAITING_KINDS = ['ask', 'plan', 'approval', 'lifecycle-approval', 'script', 'takeover', 'secure-input', 'mcp-elicitation', 'failed', 'setup-failed', 'conflict'] as const satisfies readonly WaitingItem['kind'][];
/**
 * One open workspace of the board. `lifecycle` only when it is not active. `state` in words is `stateText`
 * (`WORKSPACE_STATE_TEXT`). `needsYou`: an open item is addressed to the caller, or they hold it and it waits on a
 * person or failed. `waitingOn`: the open item its state names, else its oldest; `characters` is the whole title's
 * length when `title` is cut, `more` how many other items are open. `since`: when its state or what it waits on last
 * changed, null when not known. `heldBy`: its holders' names, none when it is free. `step`: its plan's step being
 * worked on. `lastMessage`: its main agent's, one line; `cutTo` is the characters shown when it is cut. `pullRequests`:
 * open and draft ones first, at most five, `morePullRequests` the rest, with their state as last read from GitHub (null
 * until then); absent when they could not be read.
 */
export const BoardWorkspaceCodec = wire.object({
  projectId: wire.string,
  workspaceId: wire.string,
  name: wire.string,
  phase: wire.nullable(WorkspacePhaseCodec),
  lifecycle: wire.optional(wire.string),
  state: wire.enum(WORKSPACE_STATES),
  stateText: wire.string,
  needsYou: wire.boolean,
  waitingOn: wire.optional(wire.object({ kind: wire.enum(BOARD_WAITING_KINDS), title: wire.string, characters: wire.optional(wire.integer({ min: 0 })), more: wire.optional(wire.integer({ min: 1 })) })),
  since: wire.nullable(wire.string),
  heldBy: wire.array(wire.string),
  goal: wire.optional(wire.string),
  requirements: wire.optional(wire.object({ met: wire.integer({ min: 0 }), total: wire.integer({ min: 0 }) })),
  step: wire.optional(wire.object({ index: wire.integer({ min: 1 }), count: wire.integer({ min: 1 }), title: wire.string })),
  lastMessage: wire.optional(wire.object({ text: wire.string, cutTo: wire.optional(wire.integer({ min: 1 })) })),
  stackedOn: wire.optional(wire.object({ workspaceId: wire.string, name: wire.string })),
  pullRequests: wire.optional(wire.array(wire.object({
    number: wire.integer({ min: 0 }), repository: wire.optional(wire.string),
    state: wire.nullable(wire.enum(['open', 'draft', 'merged', 'closed'])), checks: wire.nullable(wire.enum(['passing', 'failing', 'pending', 'none'])),
  }))),
  morePullRequests: wire.optional(wire.integer({ min: 1 })),
  url: wire.string,
});
export type BoardWorkspace = InputOf<typeof BoardWorkspaceCodec>;
const boardCount = wire.integer({ min: 0 });
/** The board: `asOf` is when it was read. `open`, `needsYou` and `totals` (by `state`) count every open workspace it
 * covers, on this page or not. `projects`: the projects it covers, those with the most open workspaces first, at most
 * fifty, `moreProjects` the rest. `workspaces`: one page (at most 30, fewer when their texts are long), those needing the
 * caller first, then the latest change first; `nextOffset` reads the next page, null on the last. */
export const BoardCodec = wire.object({
  asOf: wire.string,
  open: boardCount,
  needsYou: boardCount,
  totals: wire.object({ working: boardCount, person_turn: boardCount, question: boardCount, approval: boardCount, conflict: boardCount, failed: boardCount, not_started: boardCount }),
  projects: wire.array(wire.object({ projectId: wire.string, name: wire.string, open: boardCount, archived: boardCount })),
  moreProjects: boardCount,
  nextOffset: wire.nullable(wire.integer({ min: 1 })),
  workspaces: wire.array(BoardWorkspaceCodec),
});
export type Board = InputOf<typeof BoardCodec>;
/** Every open workspace the caller sees, in one project (`projectId`, an archived one too) or in all their active ones,
 * from stored rows: no workspace is opened. */
export const boardContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.optional(wire.string), offset: wire.optional(boardCount) }))
  .output(BoardCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();
const WaitUntilCodec = wire.serializable((value): value is WaitUntil => WaitUntilSchema.safeParse(value).success, { id: 'gitspace/wait-until/v1', jsonSchema: WaitUntilSchema });
/** A workspace at one moment of a wait, in the board's words. */
const WaitSideCodec = wire.object({
  state: wire.enum(WORKSPACE_STATES), stateText: wire.string, phase: wire.nullable(WorkspacePhaseCodec), needsYou: wire.boolean,
  waitingOn: wire.optional(wire.object({ kind: wire.string, title: wire.string, more: wire.optional(wire.integer({ min: 1 })) })),
});
/**
 * What a wait answers. `outcome`: `happened` (the condition held at `asOf`; `already` when it did as the call was made),
 * `time is up` (at `asOf`), `still waiting` (`handle` continues it, and nothing that happens in between is lost;
 * `command`, one line for a shell, waits for the answer and prints it, with no sign-in),
 * `script failed` (`error`), or `cancelled`. `message` is the script's. `workspaces`: those that met the condition
 * (`met`), then every other one that changed from the call (`before`; null: not on the board) to `asOf` (`now`; null:
 * gone from it), with the states it passed through `between`; at most thirty, `moreWorkspaces` the rest. None while it
 * still waits.
 */
export const WaitAnswerCodec = wire.object({
  outcome: wire.enum(['happened', 'time is up', 'still waiting', 'script failed', 'cancelled']),
  already: wire.optional(wire.boolean),
  handle: wire.optional(wire.string),
  command: wire.optional(wire.string),
  message: wire.optional(wire.string),
  error: wire.optional(wire.string),
  asked: wire.string,
  until: wire.string,
  asOf: wire.string,
  workspaces: wire.array(wire.object({
    projectId: wire.string, workspaceId: wire.string, name: wire.string, met: wire.boolean,
    before: wire.nullable(WaitSideCodec), now: wire.nullable(WaitSideCodec), between: wire.optional(wire.array(wire.string)), url: wire.string,
  })),
  moreWorkspaces: boardCount,
});
export type WaitAnswer = InputOf<typeof WaitAnswerCodec>;
/**
 * Waits for the board: a new wait (what to watch, `until`, how long), or one given its `handle` (to go on with it, or to
 * `cancel` it). GitSpace watches, as rows change; the call itself holds at most `callSeconds`. It acts on nothing, so
 * it is a query.
 */
export const waitForContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    projectId: wire.optional(wire.string), workspaceIds: wire.optional(wire.array(wire.string)), until: wire.optional(WaitUntilCodec), all: wire.optional(wire.boolean),
    timeoutSeconds: wire.optional(wire.integer({ min: 1, max: WAIT_MAX_SECONDS })), callSeconds: wire.optional(wire.integer({ min: 0, max: WAIT_CALL_SECONDS })),
    handle: wire.optional(wire.string), cancel: wire.optional(wire.boolean),
  }))
  .output(WaitAnswerCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, WorkspaceNotFound: rpcErrors.workspaceNotFound, WaitNotFound: rpcErrors.waitNotFound, WaitRefused: rpcErrors.waitRefused, OperationFailed: rpcErrors.operationFailed })
  .query();
/** A person's place in a project. Owners lead every project without a row: `joinedVia: 'owner'`, no `addedBy`. */
export const ProjectMemberCodec = wire.object({
  principalId: wire.string,
  displayName: wire.nullable(wire.string),
  accountRole: AccountRoleCodec,
  roleId: wire.string,
  role: wire.string,
  joinedVia: wire.enum(['direct', 'join', 'owner']),
  addedBy: wire.nullable(wire.string),
  addedAt: wire.nullable(wire.string),
  /** Who decides their role, for somebody who joined with GitHub. */
  source: wire.optional(RoleSourceCodec),
});
export type ProjectMember = InputOf<typeof ProjectMemberCodec>;
export const listProjectMembersContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(wire.array(ProjectMemberCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
const ProjectMemberInputCodec = wire.object({ projectId: wire.string, principalId: wire.string, roleId: wire.string });
export const addProjectMemberContract = gitspaceRpc
  .procedure()
  .input(ProjectMemberInputCodec)
  .output(ProjectMemberCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const setProjectMemberRoleContract = gitspaceRpc
  .procedure()
  .input(ProjectMemberInputCodec)
  .output(ProjectMemberCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const removeProjectMemberContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, principalId: wire.string }))
  .output(wire.object({ projectId: wire.string, principalId: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** An Admin joins a project they are not in, as Lead. */
export const joinProjectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string }))
  .output(ProjectMemberCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** A project role: a default (its edit, if any), or a custom one (`custom-<uuid>`). `holders`: memberships holding it. */
export const ProjectRoleViewCodec = wire.object({
  roleId: wire.string,
  name: wire.string,
  description: wire.string,
  fixed: wire.boolean,
  custom: wire.boolean,
  allowed: wire.array(wire.string),
  holders: wire.integer({ min: 0 }),
});
export type ProjectRoleView = InputOf<typeof ProjectRoleViewCodec>;
const ProjectRoleFields = { name: wire.string, description: wire.string, allowed: wire.array(wire.string) };
export const listProjectRolesContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(ProjectRoleViewCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const createProjectRoleContract = gitspaceRpc
  .procedure()
  .input(wire.object(ProjectRoleFields))
  .output(ProjectRoleViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Edits a default or custom role; Lead is fixed. */
export const updateProjectRoleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ roleId: wire.string, ...ProjectRoleFields }))
  .output(ProjectRoleViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Deletes a custom role no membership holds. */
export const deleteProjectRoleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ roleId: wire.string }))
  .output(wire.object({ roleId: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Names the team, or with null takes its name away: GitSpace then calls it by its Owner's name (`settings.state`). It
 * changes no address and no handle. */
export const setTeamNameContract = gitspaceRpc
  .procedure()
  .input(wire.object({ name: wire.nullable(wire.string) }))
  .output(wire.object({ name: wire.nullable(wire.string) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** An email domain invitations may go to. */
export const AllowedDomainCodec = wire.object({ domain: wire.string, addedBy: wire.string, addedAt: wire.string });
export type AllowedDomain = InputOf<typeof AllowedDomainCodec>;
export const listAllowedDomainsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(AllowedDomainCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Refuses a public email provider and a domain already allowed. */
export const addAllowedDomainContract = gitspaceRpc
  .procedure()
  .input(wire.object({ domain: wire.string }))
  .output(AllowedDomainCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Revokes the domain's pending invitations (`revokedInvites`: how many). The last domain stays while any invitation is
 * pending. */
export const removeAllowedDomainContract = gitspaceRpc
  .procedure()
  .input(wire.object({ domain: wire.string }))
  .output(wire.object({ domain: wire.string, revokedInvites: wire.integer({ min: 0 }) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** A project an invitation puts its person in once they join, as `roleId`. */
const InviteProjectCodec = wire.object({ projectId: wire.string, roleId: wire.string });
/** A team invitation (TEAMS-DESIGN §1): who it is for, as what, and the projects they join with it. `principalId`: the
 * person it admits, new or, for an address that was on the team before, the same person again. `createdBy`: who sent
 * its current link. */
export const TeamInviteCodec = wire.object({
  inviteId: wire.string,
  principalId: wire.string,
  email: wire.string,
  accountRole: AccountRoleCodec,
  projects: wire.array(InviteProjectCodec),
  status: wire.enum(['pending', 'accepted', 'revoked', 'expired']),
  createdBy: wire.string,
  createdAt: wire.string,
  expiresAt: wire.string,
});
export type TeamInvite = InputOf<typeof TeamInviteCodec>;
/** An invitation with its link, `https://<account host>/#join=<token>`. The link is the credential: only its creation and
 * its resend answer it. */
const SentTeamInviteCodec = wire.object({ invite: TeamInviteCodec, link: wire.string });
export const listTeamInvitesContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(TeamInviteCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** `invite`: the browser invitation the caller's browser signed (`encodeDeviceInviteToken`), a delegating, account-wide
 * browser invite living at most `TEAM_INVITE_TTL_MS`. Takes a `team.invite.create` step-up naming its invite id.
 * Non-browser callers omit `invite`; the confirming browser signs it when the person confirms `/confirm/<id>`. */
export const createTeamInviteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ email: wire.string, accountRole: AccountRoleCodec, projects: wire.array(InviteProjectCodec), workspace: wire.optional(wire.object({ projectId: wire.string, workspaceId: wire.string })), invite: wire.optional(wire.string) }))
  .output(SentTeamInviteCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** A new link for a pending or expired invitation, signed as for `create`; the old link stops working.
 * Non-browser callers omit `invite`; the confirming browser signs it during passkey confirmation. */
export const resendTeamInviteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ inviteId: wire.string, invite: wire.optional(wire.string) }))
  .output(SentTeamInviteCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
export const revokeTeamInviteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ inviteId: wire.string }))
  .output(TeamInviteCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** The GitHub organizations with the team's App, and who in each may join without an invitation. */
export const getTeamJoinContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(JoinStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Who would join from an organization, and what each would get, read from GitHub now. */
export const previewTeamJoinContract = gitspaceRpc
  .procedure()
  .input(wire.object({ organizationId: wire.integer({ min: 1 }), writers: wire.boolean }))
  .output(JoinPreviewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Lets an organization's members join, changes who may (`writers`), or stops it. Turning it on or changing it takes a
 * `team.github-join.set` step-up, and what the caller's browser signed then (`signed`: `signedJoinRuleSchema`, JSON).
 * `shown`: what `team.join.preview` said it was read for; a project that has another repository there since then lets
 * nobody join until an Owner or Admin accepts it. People who joined stay when it is turned off, and GitHub still decides
 * their projects. */
export const setTeamJoinContract = gitspaceRpc
  .procedure()
  .input(wire.object({ organizationId: wire.integer({ min: 1 }), on: wire.boolean, writers: wire.boolean, signed: wire.optional(wire.string), shown: wire.optional(wire.array(wire.string)) }))
  .output(JoinStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** What waits for an Owner or Admin about the projects' repositories. `changed`: names another repository has now.
 * `waiting`: changes of a project's repository, longest first. */
export const teamRepositoriesContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ changed: wire.array(ChangedRepositoryCodec), waiting: wire.array(WaitingRepositoryChangeCodec) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Says that the repository numbered `number`, which has the name `repository` on GitHub now, is the project's. Refused
 * when the name is yet another's. */
export const confirmRepositoryContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, repository: wire.string, number: wire.integer({ min: 1 }) }))
  .output(wire.object({}))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Who could join a project with GitHub once its repository is at `repositoryUrl`, asked of GitHub now. An Admin asks it of
 * the projects they are in, and of any project about the change that waits there. */
export const previewRepositoryChangeContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, repositoryUrl: wire.string }))
  .output(RepositoryChangePreviewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Accepts or declines a change of a project's repository that waits. `number`: the repository's, as the preview named it;
 * accepting is refused when GitHub answers with another now. */
export const decideRepositoryChangeContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, changeId: wire.string, accept: wire.boolean, number: wire.nullable(wire.integer({ min: 1 })) }))
  .output(wire.object({}))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Leaves the people who joined from an organization the App is gone from on the team, until somebody removes them. */
export const keepTeamJoinContract = gitspaceRpc
  .procedure()
  .input(wire.object({ organizationId: wire.integer({ min: 1 }) }))
  .output(JoinStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Who asked to join and waits for a browser of an Owner or Admin to sign for them, while joining is on (`open`). `held`:
 * somebody who was removed is not kept out by number yet, so nobody new gets in. `proof`: what the caller's browser checks
 * itself before it signs for anybody (`joinRulesProofSchema`, JSON). */
export const listJoinRequestsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.object({ open: wire.boolean, held: wire.boolean, requests: wire.array(JoinRequestCodec), proof: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Lets somebody who asked in, once GitHub says again that they may join. `admission`: what the caller's browser signed
 * (`signedJoinAdmissionSchema`, JSON). `refused`: GitHub or a rule says no by now, and their page says why. Another
 * browser may have let them in already: `in` as well. */
export const admitJoinRequestContract = gitspaceRpc
  .procedure()
  .input(wire.object({ requestId: wire.string, admission: wire.string }))
  .output(wire.object({ requestId: wire.string, status: wire.enum(['in', 'refused']) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Lets somebody who was removed join with GitHub again: a row of `keptOut`, by its person and login. For Owners. */
export const letBackContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, login: wire.string }))
  .output(JoinStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Settles a row of `keptOut` that has no number, by its person and login. `correct`: their login on GitHub, by whose
 * number they are kept out then; null: nobody can say, so nobody is kept out by this row. For Owners and Admins. */
export const settleKeptOutContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, login: wire.string, correct: wire.nullable(wire.string) }))
  .output(JoinStateCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Gives the project role of somebody who joined with GitHub back to GitHub. Answers whether they are still in the
 * project. The same rules as `projects.members.setRole`. */
export const followGitHubRoleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, principalId: wire.string }))
  .output(wire.object({ projectId: wire.string, principalId: wire.string, roleId: wire.nullable(wire.string), role: wire.nullable(wire.string) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** A project a new bot joins, as `roleId`. */
const BotProjectCodec = wire.object({ projectId: wire.string, roleId: wire.string });
/** Creates a bot (TEAMS-DESIGN §10): account role Member, `sponsorId` its sponsor (an active Owner or Admin), in
 * `projects` with roles within the caller's own there. Its commit author is `<handle>@bots.<account host>`. Takes a
 * `bot.create` step-up naming its handle and its sponsor. Returns the bot. */
export const createBotContract = gitspaceRpc
  .procedure()
  .input(wire.object({ name: wire.string, handle: wire.string, description: wire.string, sponsorId: wire.string, projects: wire.array(BotProjectCodec) }))
  .output(PersonViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Renames a bot or changes what it is for. Returns the bot. */
export const updateBotContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, name: wire.string, description: wire.string }))
  .output(PersonViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Makes `sponsorId` (an active Owner or Admin) a bot's sponsor. Returns the bot. */
export const reassignBotContract = gitspaceRpc
  .procedure()
  .input(wire.object({ principalId: wire.string, sponsorId: wire.string }))
  .output(PersonViewCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** The open requests of the bots the caller sponsors to use their own secrets, oldest first. */
export const listSponsorRequestsContract = gitspaceRpc.procedure().input(wire.object({}))
  .output(runtimeWire(z.array(SponsorRequestViewSchema), 'gitspace/sponsor-requests/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** The sponsor approves one use (passkey `secret.sponsor.approve`, target the request id) or denies it with a reason;
 * answers the request as decided. */
export const decideSponsorRequestContract = gitspaceRpc.procedure().input(runtimeWire(SponsorDecisionInputSchema, 'gitspace/sponsor-decision/v1'))
  .output(runtimeWire(SponsorRequestViewSchema, 'gitspace/sponsor-request/v1')).errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** The audit log's filters. `actor`: a principal id, or `system`; `anyPerson`: every actor but `system`. `projectId`:
 * one project, or null for account-wide rows. `from`/`to`: ISO times, `to` exclusive. `text`: a substring of the action,
 * its detail or the actor's MCP client. */
export const AuditFilterCodec = wire.object({
  actor: wire.optional(wire.string),
  anyPerson: wire.optional(wire.boolean),
  group: wire.optional(wire.enum(AUDIT_GROUPS)),
  projectId: wire.optional(wire.nullable(wire.string)),
  from: wire.optional(wire.string),
  to: wire.optional(wire.string),
  text: wire.optional(wire.string),
});
export type AuditFilter = InputOf<typeof AuditFilterCodec>;
/** One row of the audit log, newest first. `actor` and `text` are its sentence (`auditSentence`) with names resolved:
 * removed people keep theirs. `redacted`: a row in a project the caller (an Admin) is not in; it keeps its time, group
 * and project and drops who and what. `confirmedWith`: what confirmed the row's change, a passkey or the recovery key;
 * null when it took no step-up or none was due yet (bootstrap). `outcome`: `done`, or
 * `unknown` for a call recorded before it ran whose answer never confirmed it (the Worker stopped during the call). */
export const AuditRowCodec = wire.object({
  id: wire.integer({ min: 1 }),
  at: wire.string,
  actorId: wire.nullable(wire.string),
  actor: wire.string,
  via: wire.nullable(wire.string),
  group: wire.enum(AUDIT_GROUPS),
  action: wire.string,
  projectId: wire.nullable(wire.string),
  workspaceId: wire.nullable(wire.string),
  subject: wire.nullable(wire.string),
  confirmedWith: wire.nullable(wire.enum(['passkey', 'recovery-key'])),
  text: wire.string,
  redacted: wire.boolean,
  outcome: wire.enum(['done', 'unknown']),
});
export type AuditRow = InputOf<typeof AuditRowCodec>;
/** A page of the audit log for Owners and Admins (TEAMS-DESIGN §9): `cursor` continues after the page's last row. An
 * Owner reads every row; an Admin reads account-wide rows and those of projects they are in, and other projects' rows
 * redacted. */
export const listAuditContract = gitspaceRpc
  .procedure()
  .input(wire.object({ filter: AuditFilterCodec, cursor: wire.optional(wire.nullable(wire.integer({ min: 1 }))), limit: wire.optional(wire.integer({ min: 1, max: 200 })) }))
  .output(wire.object({ entries: wire.array(AuditRowCodec), cursor: wire.nullable(wire.integer({ min: 1 })) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Where an export continues: after row `after`, with `exported` rows already sent. */
const AuditExportCursorCodec = wire.object({ after: wire.integer({ min: 1 }), exported: wire.integer({ min: 0 }) });
/** One part of the filtered log as CSV or JSON, newest first, with the read scope of `audit.list`; an answer stays under
 * the RPC size limit, so an export is read part by part until `cursor` is null. CSV: the first part starts with the
 * header row and parts join with a line break. JSON: each part is an array of rows. The export ends after
 * `AUDIT_EXPORT_MAX_ROWS` rows; `truncated` says more matched. */
export const exportAuditContract = gitspaceRpc
  .procedure()
  .input(wire.object({ filter: AuditFilterCodec, format: wire.enum(['csv', 'json']), cursor: wire.optional(wire.nullable(AuditExportCursorCodec)) }))
  .output(wire.object({ format: wire.enum(['csv', 'json']), body: wire.string, rows: wire.integer({ min: 0 }), cursor: wire.nullable(AuditExportCursorCodec), truncated: wire.boolean }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** `models`: the profile's chat models; `imageModels`: its image models and `decisionModels` its classifier models
 * (both `contextWindow` null; `images`: takes input images). `byConnection` names a model's provider as profiles do, a
 * company's subscription apart from its API; without it both are the company's, one row a model, as pages and clients
 * of the releases before that read them. */
export const listAvailableModelsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ profileId: wire.string, byConnection: wire.optional(wire.boolean) }))
  .output(wire.object({ models: wire.array(AvailableModelCodec), imageModels: wire.array(AvailableModelCodec), decisionModels: wire.array(AvailableModelCodec) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();




export const UsageTotalsCodec = wire.object({
  requests: wire.number,
  input: wire.number,
  output: wire.number,
  cacheRead: wire.number,
  cacheWrite: wire.number,
  totalTokens: wire.number,
  reasoningTokens: wire.number,
  costUsd: wire.number,
});
export type UsageTotals = InputOf<typeof UsageTotalsCodec>;
export const SessionUsageReportCodec = wire.object({
  sessionId: wire.string,
  /** This session, including its direct completion calls. */
  totals: UsageTotalsCodec,
  /** Including child (subagent) sessions. */
  totalsDeep: UsageTotalsCodec,
  childSessions: wire.number,
  /** Whole-tree breakdowns, using historical selection and actual response models. */
  byModel: wire.array(wire.object({ provider: wire.string, model: wire.string, totals: UsageTotalsCodec })),
  byRole: wire.array(wire.object({ role: wire.nullable(wire.string), models: wire.array(wire.string), totals: UsageTotalsCodec })),
  byAgent: wire.array(wire.object({
    agentId: wire.string,
    agent: wire.string,
    selection: wire.enum(['role', 'pinned', 'inherited', 'unknown']),
    role: wire.nullable(wire.string),
    provider: wire.string,
    definitionSource: wire.nullable(wire.string),
    definitionPath: wire.nullable(wire.string),
    definitionRevision: wire.nullable(wire.string),
    model: wire.string,
    spawns: wire.number,
    firstAt: wire.nullable(wire.string),
    lastAt: wire.nullable(wire.string),
    totals: UsageTotalsCodec,
  })),
  byCompletion: wire.array(wire.object({
    kind: wire.string,
    role: wire.nullable(wire.string),
    provider: wire.string,
    model: wire.string,
    totals: UsageTotalsCodec,
  })),
  warnings: wire.array(wire.string),
});
export type SessionUsageReport = InputOf<typeof SessionUsageReportCodec>;

export const AgentDefinitionSetupCodec = wire.object({
  name: wire.string,
  description: wire.string,
  source: wire.string,
  path: wire.string,
  editable: wire.boolean,
  content: wire.string,
  revision: wire.string,
  modelSelectors: wire.array(wire.string),
  role: wire.nullable(wire.string),
  provider: wire.nullable(wire.string),
  model: wire.nullable(wire.string),
  selection: wire.enum(['definition', 'settings', 'inherited']),
  tools: wire.array(wire.string),
  spawns: wire.nullable(wire.string),
});
export type AgentDefinitionSetup = InputOf<typeof AgentDefinitionSetupCodec>;
export const AgentSetupViewCodec = wire.object({
  sessionId: wire.string,
  agents: wire.array(AgentDefinitionSetupCodec),
  diagnostics: wire.optional(wire.array(runtimeWire(AgentDefinitionDiagnosticSchema, 'gitspace/agent-definition-diagnostic/v1'))),
  definitionErrors: wire.optional(wire.array(wire.object({ path: wire.string, message: wire.string }))),
});
export type AgentSetupView = InputOf<typeof AgentSetupViewCodec>;
const SaveAgentDefinitionFields = {
  path: wire.string,
  expectedRevision: wire.nullable(wire.string),
  content: wire.string,
} as const;
export const SaveAgentDefinitionInputCodec = wire.object(SaveAgentDefinitionFields);
export type SaveAgentDefinitionInput = InputOf<typeof SaveAgentDefinitionInputCodec>;
export const setWorkspaceRelationsContract = gitspaceRpc
  .procedure()
  .input(wire.serializable((value): value is z.infer<typeof workspaceRelationsRequestSchema> => workspaceRelationsRequestSchema.safeParse(value).success, { id: 'gitspace/workspace-relations-request/v1', jsonSchema: workspaceRelationsRequestSchema }))
  .output(WorkspaceViewCodec)
  .errors({ WorkspaceFailure: rpcErrors.workspaceFailure, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
const stackChangeErrors = { WorkspaceFailure: rpcErrors.workspaceFailure, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed };
/** The head `workspaceId` hands its stack to `newHeadId`, one of its open members (STACKS-DESIGN §9): the new head is
 * stacked on nothing, the head's other direct members move onto it, and the head stays open at the top level.
 * `expected`: the moves the writer computed from what it last read; a stack that changed since is refused. Returns
 * the moves (`moved`; `kept` is empty). */
export const leaveStackContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, newHeadId: wire.string, expected: wire.optional(wire.array(StackMoveCodec)) }))
  .output(StackRestackCodec)
  .errors(stackChangeErrors)
  .mutation();
/** The head `workspaceId`'s stack disbanded: every open member, at any depth, stacked on nothing (STACKS-DESIGN §9).
 * `expected` as for `leaveStackContract`. */
export const disbandStackContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, expected: wire.optional(wire.array(StackMoveCodec)) }))
  .output(StackRestackCodec)
  .errors(stackChangeErrors)
  .mutation();
/** A stack change's Undo: each of `moved` (what Leave or Disband returned for the head `workspaceId`) put back whose
 * workspace is still where the change put it; the others stay, in `kept` with why. */
export const undoStackChangeContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, moved: wire.array(StackMoveCodec) }))
  .output(StackRestackCodec)
  .errors(stackChangeErrors)
  .mutation();
/** The app a workspace opens with for everybody, by its name (`apps/<name>.html` of its drive); null for none. */
export const openWorkspaceWithContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, app: wire.nullable(wire.string) }))
  .output(wire.object({ opensWith: wire.nullable(wire.string) }))
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Whether a workspace stands beside its project's agent, outside the phases, for everybody; it keeps its phase for when
 * it goes back. */
export const pinWorkspaceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, pinned: wire.boolean }))
  .output(wire.object({ pinned: wire.boolean }))
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** What a workspace is called; its id and branch stay. */
export const renameWorkspaceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, name: wire.string }))
  .output(WorkspaceViewCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** One person holding a workspace's handle. `since`: ISO time. `via`: how they came to hold it (`created`: they
 * created the workspace). `by`: who gave it to them, null when they took it themselves. */
export const WorkspaceHandleHolderCodec = wire.object({
  principalId: wire.string,
  since: wire.string,
  via: wire.enum(['claim', 'takeover', 'assign', 'accept', 'created']),
  by: wire.nullable(wire.string),
});
/** An open request for a workspace's handle (TEAMS-DESIGN §6). `note`: what the asker wrote, empty when nothing.
 * `expiresAt`: ISO time after which it reads as expired, about a day after it was made. */
export const HandleRequestCodec = wire.object({
  requestId: wire.string,
  requester: wire.string,
  note: wire.string,
  createdAt: wire.string,
  expiresAt: wire.string,
});
export type HandleRequest = InputOf<typeof HandleRequestCodec>;
/** Who holds a workspace's handle, oldest first (none: it is free), and its open requests, oldest first. */
export const WorkspaceHandleCodec = wire.object({ workspaceId: wire.string, projectId: wire.string, holders: wire.array(WorkspaceHandleHolderCodec), requests: wire.array(HandleRequestCodec) });
export type WorkspaceHandle = InputOf<typeof WorkspaceHandleCodec>;
/** The longest note a handle request carries. */
export const HANDLE_REQUEST_NOTE_MAX = 500;
export const readWorkspaceHandleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(WorkspaceHandleCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();
/** Takes the handle of a free workspace. */
export const claimWorkspaceHandleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(WorkspaceHandleCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Lets go of a workspace's handle: the caller's own, or, with `principalId`, that person's (needs `workspace.assign`;
 * they are told). */
export const releaseWorkspaceHandleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, principalId: wire.optional(wire.string) }))
  .output(WorkspaceHandleCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Asks the holders of a held workspace for its handle, with an optional note (at most `HANDLE_REQUEST_NOTE_MAX`
 * characters). One open request per asker and workspace: asking again while one is open is refused. */
export const askWorkspaceHandleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, note: wire.optional(wire.string) }))
  .output(WorkspaceHandleCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** A holder answers an open request: `add` gives the asker the handle alongside its holders, `hand-over` lets the
 * decider go and gives it to the asker, `decline` leaves the holders as they are. The asker is told. */
export const decideWorkspaceHandleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, requestId: wire.string, mode: wire.enum(['add', 'hand-over', 'decline']) }))
  .output(WorkspaceHandleCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Takes a held workspace's handle from its holders, who are told; the caller becomes its only holder. A turn already
 * running goes on with the person who started it. */
export const takeOverWorkspaceHandleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(WorkspaceHandleCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Gives a project member the handle alongside any holders; they are told. Their role must allow holding it. */
export const assignWorkspaceHandleContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, principalId: wire.string }))
  .output(WorkspaceHandleCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Where a note points, when it was left on something (Q-H7): a comment anchor on a chat turn. */
export const NoteAnchorCodec = wire.serializable((value): value is CommentAnchor => CommentAnchorSchema.safeParse(value).success, { id: 'gitspace/comment-anchor/v1', jsonSchema: CommentAnchorSchema });
/** A reply under a note: a person-to-person thread the agent never sees. `via`: the MCP client's label when written
 * through one. */
export const WorkspaceNoteReplyCodec = wire.object({
  replyId: wire.string,
  author: wire.string,
  via: wire.nullable(wire.string),
  text: wire.string,
  createdAt: wire.string,
});
export type WorkspaceNoteReply = InputOf<typeof WorkspaceNoteReplyCodec>;
/** The chat turn a note was written on: the main conversation and the turn's transcript row id. */
export const NoteTurnCodec = wire.object({ conversationId: wire.string, turnId: wire.string });
/**
 * A note: a comment by someone who does not hold the workspace's handle (TEAMS-DESIGN §6). `author`: its writer's
 * principal id; `via`: the MCP client's label when written through one. `turn`: the turn it was written on (null for a
 * note written before the workspace's first turn); `anchor`: what in that turn's agent message it is on, else null.
 * `state`: `open`; `included` in a holder's next message (`decidedBy`); `sent` with that message; `dismissed` by a holder
 * (`decidedBy`); `closed` by the workspace's archive. `includedText`: while it is included, the holder's edit of it that
 * their message carries, null until they edit it. `editedAt`: null until its writer edits it. `replies`: its thread,
 * oldest first.
 */
export const WorkspaceNoteCodec = wire.object({
  noteId: wire.string,
  author: wire.string,
  via: wire.nullable(wire.string),
  text: wire.string,
  turn: wire.nullable(NoteTurnCodec),
  anchor: wire.nullable(NoteAnchorCodec),
  createdAt: wire.string,
  editedAt: wire.nullable(wire.string),
  state: wire.enum(['open', 'included', 'sent', 'dismissed', 'closed']),
  decidedBy: wire.nullable(wire.string),
  includedText: wire.nullable(wire.string),
  decidedAt: wire.nullable(wire.string),
  replies: wire.array(WorkspaceNoteReplyCodec),
});
export type WorkspaceNote = InputOf<typeof WorkspaceNoteCodec>;
/** The longest note, and the longest reply. */
export const WORKSPACE_NOTE_MAX = COMMENT_NOTE_MAX;
/** Open notes a workspace keeps at once. */
export const WORKSPACE_OPEN_NOTES_MAX = 50;
/** Notes and replies one person writes in a workspace per minute. */
export const WORKSPACE_NOTES_PER_MINUTE = 10;
/** Replies one note keeps. */
export const WORKSPACE_NOTE_REPLIES_MAX = 100;
const noteErrors = { WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed };
const noteInput = wire.object({ workspaceId: wire.string, noteId: wire.string });
/** A workspace's notes with their threads, oldest first: every note, or those of one turn (`turnId`). Membership in
 * its project. */
export const listWorkspaceNotesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, turnId: wire.optional(wire.string) }))
  .output(wire.object({ notes: wire.array(WorkspaceNoteCodec) }))
  .errors(noteErrors)
  .query();
/** Leaves a note (at most `WORKSPACE_NOTE_MAX` characters) on the turn its `anchor` is in, else on the newest turn.
 * Needs `chatter.post`; a holder writes none. */
export const addWorkspaceNoteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, text: wire.string, anchor: wire.optional(NoteAnchorCodec) }))
  .output(WorkspaceNoteCodec)
  .errors(noteErrors)
  .mutation();
/** Its writer changes an open note's text. */
export const editWorkspaceNoteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, noteId: wire.string, text: wire.string }))
  .output(WorkspaceNoteCodec)
  .errors(noteErrors)
  .mutation();
/** Its writer deletes an open note, leaving no trace; a holder or a Lead (`notes.delete`) deletes any note, recorded in
 * the audit log. Its replies go with it. */
export const deleteWorkspaceNoteContract = gitspaceRpc
  .procedure()
  .input(noteInput)
  .output(wire.object({ noteId: wire.string }))
  .errors(noteErrors)
  .mutation();
/** Replies under a note (at most `WORKSPACE_NOTE_MAX` characters). Needs `chatter.post`. Returns the note. */
export const replyWorkspaceNoteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, noteId: wire.string, text: wire.string }))
  .output(WorkspaceNoteCodec)
  .errors(noteErrors)
  .mutation();
/** A holder dismisses an open note, or one they included; its writer gets a notice. Recorded in the audit log. */
export const dismissWorkspaceNoteContract = gitspaceRpc
  .procedure()
  .input(noteInput)
  .output(WorkspaceNoteCodec)
  .errors(noteErrors)
  .mutation();
/** A holder includes an open note in their next message. With `text` (at most `WORKSPACE_NOTE_MAX` characters), on a note
 * open or included by them, it keeps `text` as their edit of it, which their message carries. Returns the note and its
 * writer's name, as the message's "Note from <writer>" line names them. */
export const includeWorkspaceNoteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, noteId: wire.string, text: wire.optional(wire.string) }))
  .output(wire.object({ note: WorkspaceNoteCodec, writer: wire.string }))
  .errors(noteErrors)
  .mutation();
/** The holder who included a note takes it back out of their message: it is open again. */
export const takeBackWorkspaceNoteContract = gitspaceRpc
  .procedure()
  .input(noteInput)
  .output(WorkspaceNoteCodec)
  .errors(noteErrors)
  .mutation();
/** The values a workspace keeps, with who wrote them and when, what each was before, and the newest writes. Membership
 * in its project. */
export const listWorkspaceDataContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(WorkspaceDataViewCodec)
  .errors(noteErrors)
  .query();
/** Puts back what a value was before it last changed, by somebody who drives the workspace. Refused when it changed
 * since `revision`, the one they saw. */
export const putBackWorkspaceDataContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, name: wire.string, revision: wire.integer({ min: 1 }) }))
  .output(WorkspaceDataViewCodec)
  .errors(noteErrors)
  .mutation();
/** What somebody says of a version they looked at: it may go as it is, or something has to change first. */
export const ReviewDecisionCodec = wire.enum(['lgtm', 'changes']);
export type ReviewDecision = InputOf<typeof ReviewDecisionCodec>;
/** The longest note with a decision: it is a workspace note. */
export const REVIEW_NOTE_MAX = WORKSPACE_NOTE_MAX;
/** Files a review names; `fileCount` counts them all. */
export const REVIEW_FILES_SHOWN = 500;
/** A repository's CODEOWNERS file. `problem`: why it wasn't read; `skipped`: lines with a mistake, which GitHub skips too. */
const ReviewOwnersFileCodec = wire.object({ path: wire.string, problem: wire.nullable(wire.string), skipped: wire.array(wire.object({ line: wire.integer({ min: 1 }), text: wire.string, why: wire.string })) });
/**
 * A workspace's review. A version is a set of commits, each repository's head against its base, taken when a holder asks;
 * null before the first. An LGTM of an earlier version stands while every file that person has to look at reads as it did
 * then; that something has to change ends with the next version, which that person looks at again. `people`: whom the
 * holder asks now (`asked`), and whoever else has a word that stands. `said`: that word, and the version it was given on;
 * null for those still to look, of whom `before` says what they last said and on which version. `toLook`: how many files
 * they still have to look at, those that changed since they last spoke. `ownFiles`: how many of the version's files became
 * what they are while that person held the handle; what they say doesn't count for those, and they aren't asked about
 * them. `here`: they can still open the workspace; what somebody who can't said holds nothing up. A `changes` is also the
 * workspace note `noteId`. `you`: the same of the caller, asked or not, with the first files to look at by name; `since`:
 * the version they last spoke of, when what they said of it no longer stands. `changed`: files whose change is another
 * than in the version, or that it doesn't have (without a version: every changed file); null when the commits could not be
 * compared, `problem` saying why. `uncommitted`: files with changes no commit has, which no version has either.
 * `needs`: what each line of the base branch's CODEOWNERS files asks for: an LGTM of each of its files by any one of
 * `people`, who changed none of them, or where only the author owns a file, by themself or a Lead (`byLead`); by anybody
 * the holder picks when `people` is empty, since the line names only people and teams who are nobody here (`outside`).
 * It is as the files were when the version was made, and holds nothing up.
 */
export const WorkspaceReviewCodec = wire.object({
  workspaceId: wire.string,
  version: wire.nullable(wire.object({
    n: wire.integer({ min: 1 }), at: wire.string, askedBy: NamedPrincipalCodec,
    repositories: wire.array(wire.object({ repoId: wire.string, path: wire.string, head: wire.string, base: wire.string })),
    files: wire.array(wire.object({ path: wire.string, status: wire.enum(['added', 'modified', 'deleted']), additions: wire.nullable(wire.integer({ min: 0 })), deletions: wire.nullable(wire.integer({ min: 0 })) })),
    fileCount: wire.integer({ min: 1 }),
  })),
  people: wire.array(wire.object({
    principalId: wire.string, name: wire.string, asked: wire.boolean, here: wire.boolean, ownFiles: wire.integer({ min: 0 }), toLook: wire.integer({ min: 0 }),
    said: wire.nullable(wire.object({ decision: ReviewDecisionCodec, version: wire.integer({ min: 1 }), at: wire.string, note: wire.nullable(wire.string), noteId: wire.nullable(wire.string), via: wire.nullable(wire.string) })),
    before: wire.nullable(wire.object({ decision: ReviewDecisionCodec, version: wire.integer({ min: 1 }) })),
  })),
  needs: wire.array(wire.object({
    line: wire.integer({ min: 1 }), pattern: wire.string, people: wire.array(NamedPrincipalCodec), outside: wire.array(wire.string), byLead: wire.boolean,
    files: wire.array(wire.string), fileCount: wire.integer({ min: 1 }), state: wire.enum(['waiting', 'lgtm', 'changes']),
  })),
  codeowners: wire.array(ReviewOwnersFileCodec),
  you: wire.object({ ownFiles: wire.integer({ min: 0 }), toLook: wire.integer({ min: 0 }), files: wire.array(wire.string), since: wire.nullable(wire.integer({ min: 1 })) }),
  changed: wire.nullable(wire.integer({ min: 0 })),
  uncommitted: wire.integer({ min: 0 }),
  problem: wire.nullable(wire.string),
});
export type WorkspaceReview = InputOf<typeof WorkspaceReviewCodec>;
const reviewErrors = { WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed };
export const getWorkspaceReviewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(WorkspaceReviewCodec)
  .errors(reviewErrors)
  .query();
/** What changed in the files the caller still has to look at, from the version they last spoke of to the newest; refused
 * when there is no such version (`you.since` is null). */
export const sinceWorkspaceReviewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(RepositoryDiffViewCodec)
  .errors(reviewErrors)
  .query();
/** Who has to look at what is committed now, by the base branch's CODEOWNERS files, before anybody is asked. `people`:
 * owners who are here, with how many files; the caller isn't among them. `you`: files whose only owner is the caller, who
 * changed them: their own LGTM counts; `byLead`: files whose only owners changed them and may not say so, any Lead does.
 * `outside`: owners as written who are nobody here, a team among them, of files that name nobody else. `unowned`: files
 * no line gives to anybody, where there is such a file. */
export const WorkspaceReviewOwnersCodec = wire.object({
  people: wire.array(wire.object({ principalId: wire.string, name: wire.string, fileCount: wire.integer({ min: 1 }) })),
  outside: wire.array(wire.object({ owner: wire.string, fileCount: wire.integer({ min: 1 }) })),
  you: wire.integer({ min: 0 }), byLead: wire.integer({ min: 0 }), unowned: wire.integer({ min: 0 }), codeowners: wire.array(ReviewOwnersFileCodec),
});
export type WorkspaceReviewOwners = InputOf<typeof WorkspaceReviewOwnersCodec>;
export const ownersWorkspaceReviewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(WorkspaceReviewOwnersCodec)
  .errors(reviewErrors)
  .query();
/** A holder asks `people` to look at the workspace as it is committed now, in place of whoever was asked before; nobody
 * (`[]`) takes the request back. New commits make a new version, which everybody asked looks at as far as their files
 * changed, an owner only at what they own; whoever made all of its changes can't be asked. */
export const askWorkspaceReviewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, people: wire.array(wire.string) }))
  .output(WorkspaceReviewCodec)
  .errors(reviewErrors)
  .mutation();
/** What the caller says of `version`, in place of what they said of it before; refused once a newer version is out.
 * `changes` needs a note, which it leaves for the holders as a workspace note. A person says it, never a bot. */
export const markWorkspaceReviewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, version: wire.integer({ min: 1 }), decision: ReviewDecisionCodec, note: wire.nullable(wire.string) }))
  .output(WorkspaceReviewCodec)
  .errors(reviewErrors)
  .mutation();
/** Says the same on the workspace's open pull requests on GitHub, as the caller, with a login they connected. `version`:
 * the one they marked; null for what is committed now, which a holder looks at. Asked by the browser after the caller
 * said it here, which stands whatever GitHub answers: `line` tells what became of it there, null when there is no pull
 * request. */
export const reviewOnGitHubContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string, version: wire.nullable(wire.integer({ min: 1 })), decision: ReviewDecisionCodec, note: wire.nullable(wire.string) }))
  .output(wire.object({ line: wire.nullable(wire.string) }))
  .errors(reviewErrors)
  .mutation();
/** The reviews the caller has a part in, as their list of waiting workspaces shows them: those they are asked for, and
 * those of workspaces they hold. `toLook`: how many files that person still has to look at; `again`: they said something
 * of an earlier version. Read again on the live notice `waits`; it reads the project index alone. */
export const WorkspaceReviewWaitCodec = wire.object({
  workspaceId: wire.string, projectId: wire.string, version: wire.integer({ min: 1 }), askedBy: NamedPrincipalCodec, askedAt: wire.string,
  people: wire.array(wire.object({ principalId: wire.string, name: wire.string, said: wire.nullable(ReviewDecisionCodec), toLook: wire.integer({ min: 0 }), again: wire.boolean })),
});
export type WorkspaceReviewWait = InputOf<typeof WorkspaceReviewWaitCodec>;
export const listWorkspaceReviewsContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(WorkspaceReviewWaitCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
export const stackStatusContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(StackStatusCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();
/** The workspaces that have the context of `query`, archived ones too, best first, among those the caller sees: by goal,
 * first message, Review Guide, linked pull requests and issues, changed files, name and branch. At most `limit` (10
 * unless given, 30 at most). */
export const searchWorkspacesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ query: wire.string, projectId: wire.optional(wire.string), limit: wire.optional(wire.integer({ min: 1, max: 30 })) }))
  .output(wire.array(WorkspaceFoundCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** What a workspace's card has no room for, read from what the cloud stores: nothing starts. `message`: its main agent's
 * last reply in Markdown, without its gitspace-ui blocks, at most 12 000 characters. `question`: that agent's oldest
 * question that waits, with the words beside it. `requirements`: its goal's, in order; `review` waits for a person to
 * accept it. `files`: the 5 its first open pull request changes most, from GitHub, which the rest needn't wait for: `files`
 * false in the input leaves them out. `computer`: the machine its commands run on now. A part that can't be read is null or
 * empty. */
const WorkspacePeekCodec = wire.object({
  message: wire.nullable(wire.object({ text: wire.string, at: wire.nullable(wire.string) })),
  question: wire.nullable(wire.object({ id: wire.string, before: wire.nullable(wire.string), choices: wire.array(wire.object({ label: wire.string, about: wire.nullable(wire.string) })) })),
  requirements: wire.array(wire.object({ title: wire.string, state: wire.enum(['accepted', 'review', 'open']) })),
  files: wire.array(wire.object({ path: wire.string, added: wire.integer({ min: 0 }), removed: wire.integer({ min: 0 }) })),
  computer: wire.nullable(wire.string),
});
export type WorkspacePeek = InputOf<typeof WorkspacePeekCodec>;
export const workspacePeekContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, workspaceId: wire.string, files: wire.optional(wire.boolean) }))
  .output(WorkspacePeekCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** How long a workspace's newest saves of its files in the cloud took: the median and the slowest of the last few.
 * `slow`: long enough that commands stop waiting for them. */
export const WorkspaceSaveSpeedCodec = wire.object({
  projectId: wire.string, workspaceId: wire.string, at: wire.string,
  medianMs: wire.number, slowestMs: wire.number, saves: wire.number, slow: wire.boolean,
});
export type WorkspaceSaveSpeed = InputOf<typeof WorkspaceSaveSpeedCodec>;
/** The workspaces the caller sees whose files were saved in the last seven days, the slowest first. */
export const listWorkspaceSavesContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(wire.array(WorkspaceSaveSpeedCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** One save, by step, in milliseconds. `artifacts`: waiting for Cloudflare Artifacts to answer; `blocked`: the
 * workspace's one thread was busy; `others`: what else it was doing, each with how long. The three overlap. */
export const WorkspaceSaveCodec = wire.object({
  at: wire.string, by: wire.enum(['machine', 'agent']), ok: wire.boolean, totalMs: wire.number,
  steps: wire.array(wire.object({ step: wire.string, ms: wire.number, artifacts: wire.number, blocked: wire.number, others: wire.record(wire.number) })),
});
export type WorkspaceSave = InputOf<typeof WorkspaceSaveCodec>;
/** A workspace's last saves, newest first: a machine's snapshots and the file tools' writes. */
export const readWorkspaceSavesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ workspaceId: wire.string }))
  .output(wire.array(WorkspaceSaveCodec))
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** A terminal runs on the one machine the caller names. The account forwards these calls only to
 * that machine, and for a cloud workspace only while it is a ready cache attachment of the workspace. */
const terminalPlacementFields = { spaceId: wire.string, machineId: wire.string };
export const listWorkspaceTerminalsContract = gitspaceRpc
  .procedure()
  .input(wire.object(terminalPlacementFields))
  .output(wire.array(WorkspaceTerminalViewCodec))
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

export const createWorkspaceTerminalContract = gitspaceRpc
  .procedure()
  .input(wire.object(terminalPlacementFields))
  .output(WorkspaceTerminalViewCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const readWorkspaceTerminalContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...terminalPlacementFields, name: wire.string, cursor: wire.nullable(wire.number) }))
  .output(WorkspaceTerminalOutputCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, TerminalNotFound: rpcErrors.terminalNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

export const sendWorkspaceTerminalContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...terminalPlacementFields, name: wire.string, data: wire.string }))
  .output(WorkspaceTerminalViewCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, TerminalNotFound: rpcErrors.terminalNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();


export const stopWorkspaceTerminalContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...terminalPlacementFields, name: wire.string }))
  .output(WorkspaceTerminalViewCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, TerminalNotFound: rpcErrors.terminalNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

const automationProject = { projectId: wire.string };
const automationTarget = { projectId: wire.string, automationId: wire.string };

/** A project's automations, the limits and trust list they run under, its linked pull requests, issues and branches,
 * its GitHub repository and bot, and the model roles its inference profile offers a started workspace. */
export const listAutomationsContract = gitspaceRpc
  .procedure()
  .input(wire.object(automationProject))
  .output(wire.object({ automations: wire.array(AutomationViewCodec), settings: AutomationSettingsCodec, links: wire.array(AutomationLinkViewCodec), modelRoles: wire.array(wire.string), github: AutomationGitHubCodec }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** A person's automation takes effect at once (the web app, MCP). */
export const createAutomationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, draft: AutomationDraftCodec }))
  .output(AutomationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const updateAutomationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationTarget, draft: AutomationDraftCodec }))
  .output(AutomationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Also dismisses a proposal. */
export const deleteAutomationContract = gitspaceRpc
  .procedure()
  .input(wire.object(automationTarget))
  .output(wire.object({ projectId: wire.string, automationId: wire.string, deleted: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Switches on a proposal from the project agent. */
export const approveAutomationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationTarget, revision: wire.integer({ min: 1 }) }))
  .output(AutomationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Decides an automation paused when the person who turned it on left (`AutomationView.pausedFor`), at the revision the
 * caller read: `keep` runs it again in the caller's name; otherwise it is off. */
export const settlePausedAutomationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationTarget, revision: wire.integer({ min: 1 }), keep: wire.boolean }))
  .output(AutomationViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const runAutomationNowContract = gitspaceRpc
  .procedure()
  .input(wire.object(automationTarget))
  .output(AutomationRunViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, AutomationAlreadyRunning: automationErrors.automationAlreadyRunning, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const cancelAutomationRunContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, runId: wire.string }))
  .output(AutomationRunViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, RunNotFound: automationErrors.runNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Run again: a GitHub event run that ended is recorded again with all its events, delivered at once as one message. */
export const retryAutomationRunContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, runId: wire.string }))
  .output(AutomationRunViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, RunNotFound: automationErrors.runNotFound, AutomationNotFound: automationErrors.automationNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Recent runs of a project, or of one automation, newest first. */
export const automationRunsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, automationId: wire.optional(wire.string), limit: wire.optional(wire.integer({ min: 1, max: 200 })) }))
  .output(wire.array(AutomationRunViewCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** What a draft would do, without running it: its coming schedule times, or what it would do with recent recorded
 * events, or with one (`deliveryId`) its checks and its rendered instruction. */
export const testAutomationContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, draft: AutomationDraftCodec, deliveryId: wire.optional(wire.string) }))
  .output(AutomationTestCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .query();

/** The project's repository's recent GitHub deliveries, newest first, for Test with a past event. */
export const automationEventsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, limit: wire.optional(wire.integer({ min: 1, max: 100 })) }))
  .output(wire.array(AutomationRecordedEventCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Live SQLite channel states and armed timers for one stateful codemode automation. */
export const automationCodemodeChannelsContract = gitspaceRpc
  .procedure()
  .input(wire.object(automationTarget))
  .output(wire.array(CodemodeChannelViewCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Recent codemode step receipts for one automation, newest first. */
export const automationCodemodeReceiptsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationTarget, limit: wire.optional(wire.integer({ min: 1, max: 100 })) }))
  .output(wire.array(CodemodeStepReceiptCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Resets one channel's state and cancels its armed timers. */
export const resetAutomationCodemodeChannelContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationTarget, channel: wire.string }))
  .output(wire.object({ reset: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Fires an armed debounce or scheduled timer immediately for one codemode automation channel. */
export const fireAutomationCodemodeTimerContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationTarget, channel: wire.string, key: wire.string }))
  .output(wire.object({ receipt: wire.nullable(CodemodeStepReceiptCodec) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

const spaceApiTarget = { projectId: wire.string, spaceId: wire.string };

/** Reads one workspace's singleton Space API view, live endpoint URL, and OIDC discovery/token URLs. */
export const spaceApiGetContract = gitspaceRpc
  .procedure()
  .input(wire.object(spaceApiTarget))
  .output(wire.object({ view: SpaceApiViewCodec, receipts: wire.array(CodemodeStepReceiptCodec), apiUrl: wire.string, oidcDiscoveryUrl: wire.string, oidcTokenUrl: wire.string }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Approves a pending Space API proposal pinned to its canonical versionHash. */
export const spaceApiApproveContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...spaceApiTarget, versionHash: wire.string }))
  .output(SpaceApiViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Declines a pending Space API proposal without touching the active API. */
export const spaceApiDeclineContract = gitspaceRpc
  .procedure()
  .input(wire.object(spaceApiTarget))
  .output(SpaceApiViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Saves and approves a Space API draft directly (human edit). */
export const spaceApiSaveContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...spaceApiTarget, draft: SpaceApiDraftCodec }))
  .output(SpaceApiViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Disables a workspace's active Space API. */
export const spaceApiDisableContract = gitspaceRpc
  .procedure()
  .input(wire.object(spaceApiTarget))
  .output(SpaceApiViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Dry-runs a Space API draft against a sample request without mutating live DO SQLite state. */
export const spaceApiTestContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...spaceApiTarget, draft: SpaceApiDraftCodec, request: SpaceApiDryRunRequestCodec, shadowState: wire.optional(CodemodeJsonCodec) }))
  .output(SpaceApiDryRunResponseCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** A route called from an app of the workspace, as the person who has it open. It never messages the agent or moves the
 * workspace. `from`: the workspace's values the answer was made from. `workspaces`: of an answer that shows workspaces, of
 * which projects, and whether with the start of their last messages. */
export const spaceApiCallContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...spaceApiTarget, app: wire.string, route: wire.string, method: wire.enum(['GET', 'POST']), body: wire.optional(CodemodeJsonCodec) }))
  .output(wire.object({
    status: wire.integer({ min: 100, max: 599 }), body: CodemodeJsonCodec, from: wire.array(wire.string),
    workspaces: wire.optional(wire.object({ projects: wire.array(wire.string), lastMessages: wire.boolean })),
  }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** What the page of an app does, as the person who has it open: an act on a workspace of the project, a run of an approved
 * script or a value it saves, each as approved for its Space API, a message to its own agent, and that it broke.
 * `workspaceId`: the one it started. `ran`: how the script ended. `moved`: what the value is by now, so it wasn't saved. */
export const spaceApiActContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...spaceApiTarget, app: wire.string, act: AppActCodec }))
  .output(wire.object({
    workspaceId: wire.optional(wire.string), ran: wire.optional(wire.object({ exitCode: wire.nullable(wire.number), output: wire.string })),
    moved: wire.optional(wire.object({ value: CodemodeJsonCodec, revision: wire.integer({ min: 0 }) })),
  }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Resets one Space API channel's state and cancels its armed timers. */
export const spaceApiResetChannelContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...spaceApiTarget, channel: wire.string }))
  .output(wire.object({ reset: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Mints a short-lived ES256 OIDC Bearer JWT scoped to this workspace's Space API. */
export const spaceApiMintOidcTokenContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...spaceApiTarget, subject: wire.string, ttlSeconds: wire.optional(wire.integer({ min: 60, max: 3600 })) }))
  .output(SpaceApiOidcTokenGrantCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Rotates the workspace's ES256 OIDC signing keypair (immediately invalidating prior tokens). */
export const spaceApiRotateOidcKeysContract = gitspaceRpc
  .procedure()
  .input(wire.object(spaceApiTarget))
  .output(wire.object({ keyCount: wire.integer({ min: 1 }) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The distinct authors of the project's repository's latest recorded deliveries of `events`, people apart from bots,
 * each with how many of those deliveries they wrote and the newest one's arrival, newest first: the People and Bots
 * conditions suggest them. */
export const automationAuthorsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, events: wire.array(wire.enum(AUTOMATION_AUTHOR_EVENTS)) }))
  .output(AutomationAuthorsCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Run it: a saved automation acts once on a recorded delivery, with its trust and conditions checked as when it arrived. */
export const runAutomationOnEventContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationTarget, deliveryId: wire.string }))
  .output(AutomationRunViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Links a pull request, issue or branch to a workspace; refuses stealing from another active workspace unless `replace: true`. */
export const linkAutomationSubjectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, subject: AutomationSubjectRefCodec, workspaceId: wire.string, replace: wire.optional(wire.boolean) }))
  .output(AutomationLinkViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const unlinkAutomationSubjectContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, subject: AutomationSubjectRefCodec }))
  .output(wire.object({ projectId: wire.string, unlinked: wire.boolean }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

export const updateAutomationSettingsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationProject, settings: AutomationSettingsCodec }))
  .output(AutomationSettingsCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Every project's counts and recent runs, read from the account's index (it opens no project object). */
export const automationsOverviewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ limit: wire.optional(wire.integer({ min: 1, max: 200 })) }))
  .output(wire.object({ projects: wire.array(AutomationProjectSummaryCodec), runs: wire.array(AutomationRunViewCodec) }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** A project's per-workspace, per-phase exceptions to its automations' phases. */
export const listAutomationExceptionsContract = gitspaceRpc
  .procedure()
  .input(wire.object(automationProject))
  .output(wire.array(AutomationExceptionCodec))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** A person turns an automation on (`enabled` true) or off for one workspace in one phase, whatever its phases; null
 * removes the exception, so its phases decide again. */
export const setAutomationExceptionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...automationTarget, workspaceId: wire.string, phase: wire.enum(AUTOMATION_MODES), enabled: wire.nullable(wire.boolean) }))
  .output(wire.object({ exception: wire.nullable(AutomationExceptionCodec) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, AutomationNotFound: automationErrors.automationNotFound, AutomationInvalid: automationErrors.automationInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

const chatterProject = { projectId: wire.string };

/** A project's Chatter, oldest first: the newest page, older events (`before`), newer events (`after`; a browser
 * refetches when the live socket notices a project `chatter` change), or one topic's thread (`topic`). */
export const chatterWatchContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    ...chatterProject,
    after: wire.optional(wire.integer({ min: 0 })),
    before: wire.optional(wire.integer({ min: 1 })),
    topic: wire.optional(wire.string),
    limit: wire.optional(wire.integer({ min: 1, max: 100 })),
  }))
  .output(ChatterPageCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** A person's post under a topic. `id` is the client's, so a retry posts once. `similar` names an active topic close to
 * a new one; `line` is the issue state change the post caused (a tooling post opening or reopening its topic). Posts
 * reach agents' context, so posting needs `session.prompt` as `runtime.submit` does. */
export const chatterPostContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, id: wire.string, topic: wire.string, kind: wire.enum(CHATTER_KINDS), text: wire.string }))
  .output(wire.object({ post: ChatterPostCodec, topic: ChatterTopicCodec, similar: wire.nullable(ChatterTopicCodec), line: wire.nullable(ChatterTopicLineCodec) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, ChatterInvalid: chatterErrors.chatterInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The project's active topics with their counts (posted in the last 7 days, or open issues), newest first; with
 * `query`, every live topic whose key contains its normalized form. */
export const chatterTopicsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, query: wire.optional(wire.string), limit: wire.optional(wire.integer({ min: 1, max: 100 })) }))
  .output(wire.object({ topics: wire.array(ChatterTopicCodec) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Sets a topic's issue state or merges it into another topic. `topic` is the topic acted on, or the one merged into;
 * `line` is null when nothing changed. */
export const chatterTopicActContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, key: wire.string, action: ChatterTopicActionCodec }))
  .output(wire.object({ topic: ChatterTopicCodec, line: wire.nullable(ChatterTopicLineCodec) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, TopicNotFound: chatterErrors.topicNotFound, ChatterInvalid: chatterErrors.chatterInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** A workspace's issue topics, for its Issues tab: the issue topics it posted in, and those GitSpace posted in for its
 * runtime's failures; open first, then the most recently active. `posts` are their tooling posts by this workspace (or
 * by GitSpace for it), newest first, a few per topic. */
export const chatterIssuesContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, workspaceId: wire.string }))
  .output(wire.object({ topics: wire.array(ChatterTopicCodec), posts: wire.array(ChatterPostCodec) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Sends an issue topic out as the person: files it with GitSpace from `workspaceId`, or returns a GitHub issue draft
 * link (`shareDraft`) at GitSpace's or the project's repository. Either is recorded on the topic as `filed`. Decides
 * as the person (`operator.decide`); a draft also needs `account.admin`. */
export const chatterFileIssueContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, workspaceId: wire.string, key: wire.string, action: ChatterFileActionCodec }))
  .output(wire.object({ topic: ChatterTopicCodec, shareDraft: wire.nullable(wire.string) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, TopicNotFound: chatterErrors.topicNotFound, ChatterInvalid: chatterErrors.chatterInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The project's Chatter volumes for the sidebar's indicators: the strips people set, the project mute and who posted in
 * the last few seconds (docs/CHATTER-DESIGN.md §7). */
export const chatterVolumesContract = gitspaceRpc
  .procedure()
  .input(wire.object(chatterProject))
  .output(ChatterVolumesCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Sets a strip's fader notch (`level`), its M (`muted`), or both: `strip` is a workspace of the project or `project`
 * for the project agent. A change writes a volume line into the stream; `line` is null when nothing changed. */
export const chatterSetVolumeContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, strip: wire.string, level: wire.optional(wire.enum(CHATTER_LEVELS)), muted: wire.optional(wire.boolean) }))
  .output(wire.object({ volumes: ChatterVolumesCodec, line: wire.nullable(ChatterVolumeLineCodec) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, ChatterInvalid: chatterErrors.chatterInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Mutes (`on`) or unmutes Chatter for the project: posts stay in the stream and in `chatter_read`, and no agent gets
 * a digest while it is muted. A change writes a line into the stream; `line` is null when nothing changed. */
export const chatterSetProjectMuteContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, on: wire.boolean }))
  .output(wire.object({ volumes: ChatterVolumesCodec, line: wire.nullable(ChatterProjectMuteLineCodec) }))
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Who hears one post (`offset`), read from the digests built over it. */
export const chatterHearingsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, offset: wire.integer({ min: 1 }) }))
  .output(ChatterHearingsCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Hear as: one listener's digest (`listener` a workspace id or `project` for the project agent), the latest the
 * Chatter object built for it, or, when none is built, its floor and the newest topics since it last heard. */
export const chatterDigestPreviewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...chatterProject, listener: wire.string }))
  .output(ChatterDigestCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

const inspectorSpaceRequestCodec = wire.object({
  spaceId: wire.string,
  expectedGeneration: wire.optional(wire.integer({ min: 0 })),
});
const inspectorRepositoryModeCodec = wire.enum(['current', 'working', 'staged', 'base']);
const inspectorReadErrors = {
  WorkspaceNotFound: rpcErrors.workspaceNotFound,
  SpaceGenerationConflict: rpcErrors.spaceGenerationConflict,
  InspectorState: rpcErrors.inspectorState,
  OperationFailed: rpcErrors.operationFailed,
};
const inspectorMutationErrors = {
  ...inspectorReadErrors,
  InspectorConflict: rpcErrors.inspectorConflict,
};

/** The built-in skills of the team's list or the caller's own (`scope`), and a change of one, as tabs opened before
 * `skills.library` read them. A skill whose standard is off reads as not enabled, and written ones are left out. */
export const listSkillsContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: SkillListScopeCodec }))
  .output(wire.array(SkillViewCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

export const updateSkillContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: SkillListScopeCodec, update: SkillUpdateCodec }))
  .output(SkillViewCodec)
  .errors({ SkillConflict: rpcErrors.skillConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The team's skill list or the caller's own (`scope`), built-in and written. Anyone reads the team's and Owners and
 * Admins change it; a person's own is theirs alone (`procedurePolicyFor`). */
export const skillLibraryContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: SkillListScopeCodec }))
  .output(wire.array(LibrarySkillCodec))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** A skill's instructions, in Markdown. */
export const readSkillContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: SkillListScopeCodec, id: wire.string }))
  .output(wire.object({ id: wire.string, text: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

/** A new skill (`newSkillSchema`), and where it is on. */
export const createSkillContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: SkillListScopeCodec, id: wire.string, description: wire.string, text: wire.string, standard: SkillSwitchesCodec, assignments: wire.array(SkillPlaceCodec) }))
  .output(LibrarySkillCodec)
  .errors({ SkillInvalid: rpcErrors.skillInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** A written skill's description and instructions (`skillTextSchema`). */
export const editSkillContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: SkillListScopeCodec, id: wire.string, expectedRevision: wire.number, description: wire.string, text: wire.string }))
  .output(LibrarySkillCodec)
  .errors({ SkillConflict: rpcErrors.skillConflict, SkillInvalid: rpcErrors.skillInvalid, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Where a skill is on, and whether MCP clients are offered it. `assignments` replaces every project's setting. */
export const configureSkillContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: SkillListScopeCodec, id: wire.string, expectedRevision: wire.number, enabled: wire.boolean, standard: SkillSwitchesCodec, assignments: wire.array(SkillPlaceCodec), offered: wire.boolean }))
  .output(LibrarySkillCodec)
  .errors({ SkillConflict: rpcErrors.skillConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Where a team skill is on in one project; `place` null: as its standard says. */
export const assignSkillContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, id: wire.string, expectedRevision: wire.number, place: wire.nullable(SkillSwitchesCodec) }))
  .output(LibrarySkillCodec)
  .errors({ SkillConflict: rpcErrors.skillConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Deletes a written skill. */
export const deleteSkillContract = gitspaceRpc
  .procedure()
  .input(wire.object({ scope: SkillListScopeCodec, id: wire.string, expectedRevision: wire.number }))
  .output(wire.object({ id: wire.string }))
  .errors({ SkillConflict: rpcErrors.skillConflict, OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** Canonical inspection context; never materializes a repository or opens a workspace. */
export const InspectorViewCodec = wire.object({
  identity: InspectorIdentityCodec,
  project: InspectorProjectCodec,
  workspace: InspectorWorkspaceCodec,
  workspaces: wire.array(InspectorWorkspaceCodec),
  machines: wire.array(FleetMachineViewCodec),
  placement: wire.nullable(wire.object({
    state: wire.enum(['open', 'closing', 'closed', 'opening']),
    machineId: wire.nullable(wire.string),
    generation: wire.number,
    updatedAt: wire.string,
  })),
  overview: InspectorOverviewCodec,
  artifacts: wire.array(ArtifactViewCodec),
  /** The latest creation operation of a worktree; null for a base space or a workspace without one. */
  creation: wire.nullable(wire.object({
    operationId: wire.string,
    state: wire.enum(['queued', 'claimed', 'running', 'blocked', 'failed', 'succeeded', 'canceled']),
    error: wire.nullable(wire.string),
    steps: wire.array(wire.object({
      id: wire.string,
      label: wire.string,
      state: wire.enum(['queued', 'claimed', 'running', 'blocked', 'failed', 'succeeded', 'canceled']),
      message: wire.nullable(wire.string),
    })),
    updatedAt: wire.string,
  })),
});
export type InspectorView = InputOf<typeof InspectorViewCodec>;
export const inspectorViewContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, workspaceId: wire.nullable(wire.string) }))
  .output(InspectorViewCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

export const inspectorTranscriptContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, workspaceId: wire.nullable(wire.string) }))
  .output(TranscriptChunkCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .subscription();

export const inspectorTranscriptPageContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, workspaceId: wire.nullable(wire.string), ...TranscriptPageRequestFields }))
  .output(TranscriptPageCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

export const inspectorTranscriptContentContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, workspaceId: wire.nullable(wire.string), ...TranscriptContentRequestFields }))
  .output(TranscriptContentPageCodec)
  .errors({ ProjectNotFound: rpcErrors.projectNotFound, WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

/** Read-only live-holder decision; unlike fleet reconciliation, this cannot resume a machine. */
export const inspectorAvailabilityContract = gitspaceRpc
  .procedure()
  .input(wire.object({ projectId: wire.string, workspaceId: wire.nullable(wire.string) }))
  .output(wire.object({ runtimeAvailable: wire.boolean }))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();

export const inspectorOverviewContract = gitspaceRpc
  .procedure()
  .input(inspectorSpaceRequestCodec)
  .output(InspectorOverviewCodec)
  .errors(inspectorReadErrors)
  .query();

export const inspectorJournalContract = gitspaceRpc
  .procedure()
  .input(inspectorSpaceRequestCodec)
  .output(wire.array(JournalEntryViewCodec))
  .errors(inspectorReadErrors)
  .query();

export const inspectorTracesBootstrapContract = gitspaceRpc
  .procedure()
  .input(runtimeWire(traceBootstrapInputSchema, 'gitspace/trace-bootstrap-input/v1'))
  .output(runtimeWire(traceBootstrapOutputSchema, 'gitspace/trace-bootstrap-output/v1'))
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** The newest synced traces, without their text; `get` reads one whole. */
export const inspectorTracesListContract = gitspaceRpc
  .procedure()
  .input(runtimeWire(listSyncedTracesInputSchema, 'gitspace/list-synced-traces-input/v1'))
  .output(runtimeWire(z.array(syncedTraceSummarySchema), 'gitspace/synced-trace-summaries/v1'))
  .errors(inspectorReadErrors)
  .query();

export const inspectorTracesGetContract = gitspaceRpc
  .procedure()
  .input(runtimeWire(getSyncedTraceInputSchema, 'gitspace/get-synced-trace-input/v1'))
  .output(runtimeWire(syncedTraceRecordSchema, 'gitspace/synced-trace-record/v1'))
  .errors(inspectorReadErrors)
  .query();

/** Attaches a scrubbed note-anchored conversation trace from an external MCP client directly onto a workspace Journal & Main Chat. */
export const inspectorTracesAttachContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    projectId: wire.string,
    workspaceId: wire.string,
    title: wire.string,
    noteId: wire.optional(wire.string),
    sourceCli: wire.optional(wire.enum(['claude-code', 'omp', 'codex', 'cursor', 'mcp'])),
    model: wire.optional(wire.nullable(wire.string)),
    turns: wire.array(wire.object({
      prompt: wire.string,
      thinking: wire.optional(wire.nullable(wire.string)),
      assistant: wire.optional(wire.nullable(wire.string)),
      tools: wire.optional(wire.array(wire.object({
        tool: wire.string,
        target: wire.optional(wire.nullable(wire.string)),
        status: wire.optional(wire.enum(['done', 'error'])),
        output: wire.optional(wire.nullable(wire.string)),
      }))),
    })),
  }))
  .output(runtimeWire(syncedTraceRecordSchema, 'gitspace/synced-trace-record/v1'))
  .errors(inspectorMutationErrors)
  .mutation();

/** Asks a read-only Ghost about a workspace's transcript, drive, Journal, and synced external traces. */
export const ghostAskContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    projectId: wire.string,
    workspaceId: wire.optional(wire.nullable(wire.string)),
    question: wire.string,
    ghostId: wire.optional(wire.nullable(wire.string)),
    conversationId: wire.optional(wire.nullable(wire.string)),
    until: wire.optional(wire.nullable(wire.integer({ min: 0 }))),
  }))
  .output(runtimeWire(GhostAskResultSchema, 'gitspace/ghost-ask-result/v1'))
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .query();

export const inspectorReviewThreadsContract = gitspaceRpc
  .procedure()
  .input(inspectorSpaceRequestCodec)
  .output(wire.array(ReviewThreadViewCodec))
  .errors(inspectorReadErrors)
  .query();

export const InspectorArtifactContentCodec = wire.union([
  wire.object({
    type: wire.literal('metadata'),
    url: wire.string,
    mediaType: wire.nullable(wire.string),
    text: wire.boolean,
    size: wire.integer({ min: 0, max: 16 * 1024 * 1024 }),
  }),
  wire.object({ type: wire.literal('chunk'), base64: base64String }),
]);

export const inspectorReadArtifactContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), url: wire.string, hash: wire.nullable(wire.string) }))
  .output(InspectorArtifactContentCodec)
  .errors(inspectorReadErrors)
  .subscription();

/** Finite native snapshot pages; cursors bind to the source snapshot. */
export const inspectorReadArtifactPageContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), url: wire.string, hash: wire.nullable(wire.string), cursor: wire.nullable(wire.string), limit: wire.integer({ min: 1, max: 100 }) }))
  .output(wire.object({ items: wire.array(InspectorArtifactContentCodec), nextCursor: wire.nullable(wire.string) }))
  .errors(inspectorReadErrors)
  .query();

/** A short-lived absolute URL on the account origin (`https://<account>/files/…`) serving one drive file over plain HTTP
 * (byte ranges, caching): media elements play it, downloads save it and MCP clients fetch it, with no bytes copied
 * through RPC and no credentials. `hash` asks for that version (`sha256:…`) rather than the current one; `hash` in the
 * output is the version served. */
export const inspectorArtifactFileContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), url: wire.string, hash: wire.nullable(wire.string) }))
  .output(wire.object({ url: uriString, downloadUrl: uriString, size: wire.integer({ min: 0 }), mediaType: wire.nullable(wire.string), expiresAt: wire.string, hash: wire.string }))
  .errors(inspectorReadErrors)
  .query();

/** The versions a drive file had before the one `before` names (its hash and the time it was written), or before its
 * current one: newest first, `limit` of them, `more` when the drive holds still earlier ones. A file no longer in the
 * drive has none to ask for. */
export const inspectorArtifactVersionsContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), url: wire.string,
    before: wire.nullable(wire.object({ hash: wire.string, writtenAt: wire.string })), limit: wire.integer({ min: 1, max: 10 }),
  }))
  .output(wire.object({
    versions: wire.array(wire.object({ hash: wire.string, size: wire.integer({ min: 0 }), writtenAt: wire.nullable(wire.string) })),
    more: wire.boolean,
  }))
  .errors(inspectorReadErrors)
  .query();

export const inspectorReadResourceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), sessionId: wire.nullable(wire.string), url: wire.string }))
  .output(InspectorArtifactContentCodec)
  .errors(inspectorReadErrors)
  .subscription();

export const inspectorReadResourcePageContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), sessionId: wire.nullable(wire.string), url: wire.string, cursor: wire.nullable(wire.string), limit: wire.integer({ min: 1, max: 100 }) }))
  .output(wire.object({ items: wire.array(InspectorArtifactContentCodec), nextCursor: wire.nullable(wire.string) }))
  .errors(inspectorReadErrors)
  .query();

export const inspectorWriteArtifactContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), url: wire.string, mediaType: wire.nullable(wire.string), base64: base64String }))
  .output(ArtifactViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

/** Fetches a public https file (`url`, typically a short-lived signed link) into `<folder>/<fileName>` of the space's
 * writable drive, placed as `inspectorBeginArtifactUploadContract` places an upload (`folder` absent: `uploads`).
 * `fileName` absent: the response's `Content-Disposition` name, else the URL's last path segment; `mediaType` absent:
 * the response's `Content-Type`. The bytes are stored as they arrive, up to `DRIVE_FILE_MAX_BYTES`, so no request body
 * cap applies; `sha256` (hexadecimal) is checked before the file is listed. */
export const inspectorImportArtifactContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), url: uriString,
    folder: wire.optional(wire.string), fileName: wire.optional(wire.string), mediaType: wire.optional(wire.string), sha256: wire.optional(wire.string),
  }))
  .output(ArtifactViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

/** Raw bytes per chunk. Base64 plus the envelope must stay under the result-rpc
 * client's 1 MiB request cap and the account Worker's 512 KiB space-routed body cap. */
export const ARTIFACT_UPLOAD_CHUNK_BYTES = 256 * 1024;
const artifactUploadRequestFields = { spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), uploadId: wire.string };

/** Where upload links live: `<UPLOAD_LINK_PATH>/<token>`. A link is one begun upload's capability: `PUT <link>/parts/<n>`
 * (1-based raw parts with their Content-Length), `POST <link>/complete`, `DELETE <link>`; no other authentication. */
export const UPLOAD_LINK_PATH = '/api/uploads';

/** Reserves `<folder>/<fileName>` in the space's writable mount (`folder` absent: `uploads`; empty: the drive's root);
 * the file is listed only after commit. `sha256` is the
 * whole file's hexadecimal SHA-256 (`Sha256State` hashes a large `File` slice by slice): the file is stored under it as
 * it arrives, up to `DRIVE_FILE_MAX_BYTES`, and commit refuses bytes that do not match it. Bytes travel either as
 * `chunkBytes` base64 chunks over RPC, or as raw `partBytes` parts through `link` (`UPLOAD_LINK_PATH`), which also
 * commits (answering with the artifact) and aborts. */
export const inspectorBeginArtifactUploadContract = gitspaceRpc
  .procedure()
  .input(wire.object({
    spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), fileName: wire.string, folder: wire.optional(wire.string),
    size: wire.integer({ min: 1, max: DRIVE_FILE_MAX_BYTES }), sha256: wire.string, mediaType: wire.nullable(wire.string),
  }))
  .output(wire.object({ uploadId: wire.string, url: wire.string, link: wire.string, chunkBytes: wire.integer({ min: 1 }), partBytes: wire.integer({ min: 1 }) }))
  .errors(inspectorMutationErrors)
  .mutation();

/** Offsets are strictly sequential; resending the last stored chunk is idempotent. */
export const inspectorUploadArtifactChunkContract = gitspaceRpc
  .procedure()
  .input(wire.object({ ...artifactUploadRequestFields, offset: wire.integer({ min: 0 }), sha256: wire.string, data: base64String }))
  .output(wire.object({ received: wire.integer({ min: 0 }) }))
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorCommitArtifactUploadContract = gitspaceRpc
  .procedure()
  .input(wire.object(artifactUploadRequestFields))
  .output(ArtifactViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorAbortArtifactUploadContract = gitspaceRpc
  .procedure()
  .input(wire.object(artifactUploadRequestFields))
  .output(wire.object({ aborted: wire.boolean }))
  .errors(inspectorMutationErrors)
  .mutation();

export const InspectorArtifactCatalogCodec = wire.object({
  artifacts: wire.array(ArtifactViewCodec),
  scopes: wire.array(wire.object({ workspaceId: wire.string, generation: wire.integer({ min: 0 }) })),
});
export const ArtifactShareViewCodec = wire.object({
  id: wire.string,
  url: uriString,
  artifactUrl: wire.string,
  hash: wire.string,
  createdAt: wire.string,
  expiresAt: wire.nullable(wire.string),
});
export type ArtifactShareView = InputOf<typeof ArtifactShareViewCodec>;
export const inspectorListArtifactsContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })) }))
  .output(InspectorArtifactCatalogCodec).errors(inspectorReadErrors).query();
export const inspectorCopyArtifactsContract = gitspaceRpc.procedure()
  .input(wire.object({
    spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }),
    expectedProjectGeneration: wire.integer({ min: 0 }),
    files: wire.array(wire.object({ url: wire.string, hash: wire.string, destinationPath: wire.string, expectedDestinationHash: wire.nullable(wire.string) })),
  }))
  .output(InspectorArtifactCatalogCodec).errors(inspectorMutationErrors).mutation();
/** Removes files from the space's own writable drive in one generation; another drive's files are refused. */
export const inspectorDeleteArtifactsContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), urls: wire.array(wire.string) }))
  .output(InspectorArtifactCatalogCodec).errors(inspectorMutationErrors).mutation();
export const inspectorListArtifactSharesContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), url: wire.string }))
  .output(wire.array(ArtifactShareViewCodec)).errors(inspectorReadErrors).query();
export const inspectorCreateArtifactShareContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), url: wire.string, hash: wire.string, expiresAt: wire.nullable(wire.string) }))
  .output(ArtifactShareViewCodec).errors(inspectorMutationErrors).mutation();
export const inspectorRevokeArtifactShareContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), id: wire.string }))
  .output(wire.object({ revoked: wire.boolean })).errors(inspectorMutationErrors).mutation();

/** A read-only link to one revision of a workspace's Review Guide, covering `repositories` (GitHub `owner/name`), led
 * by `repository`, the workspace's first. `public`: anyone with the link (every repository public); `github`: readers
 * sign in with GitHub and must be able to read every one. */
export const GuideShareViewCodec = wire.object({
  id: wire.string,
  url: uriString,
  access: wire.enum(['public', 'github']),
  repository: wire.string,
  repositories: wire.array(wire.string),
  guideRevision: wire.integer({ min: 0 }),
  headCommit: wire.string,
  createdAt: wire.string,
  expiresAt: wire.nullable(wire.string),
});
export type GuideShareView = InputOf<typeof GuideShareViewCodec>;
/** Every stored revision of the workspace's Review Guide, newest first. */
export const inspectorGuideRevisionsContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })) }))
  .output(wire.array(ChangeGuideRevisionSummaryCodec)).errors(inspectorReadErrors).query();
/** One revision of the workspace's Review Guide with its sections and reviewer state; the latest when `revision` is absent. */
export const inspectorGetGuideContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), revision: wire.optional(wire.integer({ min: 1 })) }))
  .output(ChangeGuideViewCodec).errors(inspectorReadErrors).query();
/** One exhibit's diff in a revision of the workspace's Review Guide (the latest when `revision` is absent), between that
 * revision's recorded base and head commits; with `sinceRevision`, between that earlier revision's head and this one's. */
export const inspectorGuideDiffContract = gitspaceRpc.procedure()
  .input(wire.object({
    spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), path: wire.string,
    revision: wire.optional(wire.integer({ min: 1 })), sinceRevision: wire.optional(wire.integer({ min: 1 })),
  }))
  .output(RepositoryDiffViewCodec).errors(inspectorReadErrors).query();
export const inspectorListGuideSharesContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })) }))
  .output(wire.array(GuideShareViewCodec)).errors(inspectorReadErrors).query();
export const inspectorCreateGuideShareContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), expiresAt: wire.nullable(wire.string) }))
  .output(GuideShareViewCodec).errors(inspectorMutationErrors).mutation();
export const inspectorRevokeGuideShareContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.integer({ min: 0 }), id: wire.string }))
  .output(wire.object({ revoked: wire.boolean })).errors(inspectorMutationErrors).mutation();

/** Finite tree snapshot in bounded chunks. Accept the snapshot only after clean stream completion. */
export const inspectorRepositoryTreeContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), mode: inspectorRepositoryModeCodec, path: wire.nullable(wire.string), shallow: wire.optional(wire.boolean) }))
  .output(wire.array(RepositoryTreeEntryCodec))
  .errors(inspectorReadErrors)
  .subscription();

export const inspectorRepositoryTreePageContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), mode: inspectorRepositoryModeCodec, path: wire.nullable(wire.string), shallow: wire.optional(wire.boolean), cursor: wire.nullable(wire.string), limit: wire.integer({ min: 1, max: 100 }) }))
  .output(wire.object({ items: wire.array(wire.array(RepositoryTreeEntryCodec)), nextCursor: wire.nullable(wire.string) }))
  .errors(inspectorReadErrors)
  .query();

export const inspectorRepositoryStatusContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), mode: inspectorRepositoryModeCodec, path: wire.nullable(wire.string) }))
  .output(wire.array(RepositoryStatusEntryCodec))
  .errors(inspectorReadErrors)
  .query();

export const inspectorRepositoryFileContract = gitspaceRpc
  .procedure()
  // `commit` reads the file as it was at that commit instead of in `mode`.
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), mode: inspectorRepositoryModeCodec, path: wire.string, commit: wire.optional(wire.string) }))
  .output(RepositoryFileViewCodec)
  .errors(inspectorReadErrors)
  .query();

export const inspectorRepositoryDiffContract = gitspaceRpc
  .procedure()
  .input(wire.object({ spaceId: wire.string, expectedGeneration: wire.optional(wire.integer({ min: 0 })), mode: inspectorRepositoryModeCodec, path: wire.nullable(wire.string), baseRef: wire.nullable(wire.string) }))
  .output(RepositoryDiffViewCodec)
  .errors(inspectorReadErrors)
  .query();

export const inspectorPutGoalContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: PutGoalInputCodec }))
  .output(GoalRecordViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorAttachRequirementEvidenceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: AttachRequirementEvidenceInputCodec }))
  .output(GoalRecordViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

/** The person accepts a requirement or reopens it: a browser, or a client granted `operator.decide`. */
export const inspectorSetRequirementAcceptanceContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: SetRequirementAcceptanceInputCodec }))
  .output(GoalRecordViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorPutWorkflowContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: PutWorkflowInputCodec }))
  .output(WorkflowViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorWaiveWorkflowGateContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: WaiveWorkflowGateInputCodec }))
  .output(WorkflowViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorPutRubricContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: PutRubricInputCodec }))
  .output(RubricViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorAppendRubricJudgmentContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: AppendRubricJudgmentInputCodec }))
  .output(RubricViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorStartJournalPhaseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: StartJournalPhaseInputCodec }))
  .output(JournalEntryViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorEndJournalPhaseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: EndJournalPhaseInputCodec }))
  .output(JournalEntryViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorAppendJournalEntryContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: AppendJournalEntryInputCodec }))
  .output(JournalEntryViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorPutChangeGuideContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: PutChangeGuideInputCodec }))
  .output(ChangeGuideViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorPutChangeGuideSectionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: PutChangeGuideSectionInputCodec }))
  .output(ChangeGuideViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorRemoveChangeGuideSectionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: RemoveChangeGuideSectionInputCodec }))
  .output(ChangeGuideViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorMoveChangeGuideSectionContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: MoveChangeGuideSectionInputCodec }))
  .output(ChangeGuideViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

export const inspectorMarkGuideSectionReadContract = gitspaceRpc
  .procedure()
  .input(wire.object({ expectedGeneration: wire.integer({ min: 0 }), input: MarkGuideSectionReadInputCodec }))
  .output(ChangeGuideViewCodec)
  .errors(inspectorMutationErrors)
  .mutation();

/** Where every space of the account lives right now; the routing table for clients that span machines. */
export const SpacePlacementViewCodec = wire.object({
  spaceId: wire.string,
  projectId: wire.string,
  kind: wire.enum(['base', 'worktree']),
  holderId: wire.string,
  state: wire.string,
  /** The authority lease generation; status from an older lease must not be reused. */
  generation: wire.number,
  /** The holder's RPC endpoint, null when it is unknown or the holder is offline. */
  endpoint: wire.nullable(wire.string),
});
export type SpacePlacementView = InputOf<typeof SpacePlacementViewCodec>;
/** Self-development: GitSpace built from a workspace, launched across account-owned targets. */
export const ReleaseStatusWireCodec = wire.enum(['pending', 'applied', 'failed', 'skipped']);
export const ReleaseTargetWireCodec = wire.enum(['worker', 'machine', 'frontend']);
export const ReleaseArtifactWireCodec = wire.object({ key: wire.string, hash: wire.string, size: wire.number });
export const ReleaseSourceWireCodec = wire.union([
  wire.object({ kind: wire.literal('workspace'), workspaceId: wire.string, commit: wire.string, uncommittedFiles: wire.nullable(wire.number) }),
  wire.object({ kind: wire.literal('canonical'), repository: wire.string, branch: wire.nullable(wire.string), commit: wire.string }),
  wire.object({ kind: wire.literal('release'), tag: wire.nullable(wire.string), pin: wire.string }),
]);
export const LaunchSourceWireCodec = wire.union([
  wire.object({ kind: wire.literal('workspace'), workspaceId: wire.string }),
  wire.object({ kind: wire.literal('canonical'), repository: wire.string, branch: wire.string, commit: wire.string }),
  wire.object({ kind: wire.literal('release'), sha: wire.string }),
]);
export type LaunchSourceView = InputOf<typeof LaunchSourceWireCodec>;
export const CanonicalHeadWireCodec = wire.object({ repository: wire.string, branch: wire.string, commit: wire.string, checkedAt: wire.string });
export const ReleaseRecordWireCodec = wire.object({
  sha: wire.string,
  label: wire.string,
  source: wire.nullable(ReleaseSourceWireCodec),
  builtBy: wire.string,
  createdAt: wire.string,
  inferenceVersion: wire.optional(wire.literal(1)),
  artifacts: wire.object({ worker: wire.nullable(ReleaseArtifactWireCodec), machine: wire.nullable(ReleaseArtifactWireCodec), frontend: wire.nullable(ReleaseArtifactWireCodec), portable: wire.optional(ReleaseArtifactWireCodec) }),
  status: wire.object({ worker: ReleaseStatusWireCodec, frontend: ReleaseStatusWireCodec, machines: wire.record(ReleaseStatusWireCodec) }),
  error: wire.nullable(wire.string),
  machineErrors: wire.optional(wire.record(wire.string)),
  machineLaunchedAt: wire.optional(wire.string),
  /** Worker startup Cloudflare measured at the release's last upload; `startupWarning` is set from 700 ms. */
  startupTimeMs: wire.optional(wire.nullable(wire.number)),
  startupWarning: wire.optional(wire.nullable(wire.string)),
  /** Why the release can't be launched any more, in words: the team's storage has moved past it. Null when it can. */
  refusal: wire.optional(wire.nullable(wire.string)),
});
/** The account's latest launch, as the building machine (or, for a release it holds, the account) reported it; phases
 * also arrive as `deployment` fact events. */
export const LaunchProgressWireCodec = wire.object({
  launchId: wire.string,
  source: LaunchSourceWireCodec,
  targets: wire.array(ReleaseTargetWireCodec),
  sha: wire.nullable(wire.string),
  phase: wire.string,
  message: wire.string,
  status: wire.enum(['running', 'succeeded', 'failed']),
  error: wire.nullable(wire.string),
  startedAt: wire.string,
  updatedAt: wire.string,
});
export type LaunchProgressView = InputOf<typeof LaunchProgressWireCodec>;
export const DeploymentStatusWireCodec = wire.object({
  desired: wire.object({ worker: wire.nullable(wire.string), machine: wire.nullable(wire.string), frontend: wire.nullable(wire.string), updatedAt: wire.string }),
  /** The release the GitSpace project runs; a target with no selection follows it. */
  defaultRelease: wire.nullable(wire.string),
  current: wire.object({
    worker: wire.object({ sha: wire.nullable(wire.string), version: wire.nullable(wire.string) }),
    platformWorker: wire.optional(wire.object({ sha: wire.nullable(wire.string), version: wire.nullable(wire.string) })),
    machines: wire.record(wire.object({ sha: wire.nullable(wire.string), generation: wire.nullable(wire.string) })),
  }),
  releases: wire.array(ReleaseRecordWireCodec),
  /** Each machine's admission to agent execution: `admission` `ready` means it speaks the execution protocol, not that
   * it runs `targetSha`, the release it is asked to follow. `runningSha` is the release it runs; `update` is its move to
   * `targetSha` when it runs another (`failed` with the machine's reason; `waitingSince` while it waits for work on the
   * machine to end before it starts). */
  machineExecution: wire.optional(wire.record(wire.object({
    version: wire.nullable(wire.number), required: wire.literal(1),
    admission: wire.enum(['ready', 'updating', 'blocked']),
    targetSha: wire.nullable(wire.string), error: wire.nullable(wire.string),
    runningSha: wire.nullable(wire.string),
    update: wire.nullable(wire.object({ sha: wire.string, state: wire.enum(['updating', 'failed']), error: wire.nullable(wire.string), waitingSince: wire.optional(wire.string) })),
  }))),
  machineFeatures: wire.optional(wire.record(wire.array(wire.string))),
  launch: wire.nullable(LaunchProgressWireCodec),
  canonical: wire.nullable(CanonicalHeadWireCodec),
  /** `install`: a direct install, which upgrades by deploying and refuses Worker and frontend launches
   * (`RELEASES_INSTALL_MANAGED`); `account` or absent: it upgrades by launching. */
  upgrades: wire.optional(wire.enum(['account', 'install'])),
});
export type DeploymentStatusView = InputOf<typeof DeploymentStatusWireCodec>;
export const deploymentStatusContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(DeploymentStatusWireCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .query();
/** Build a workspace checkout, or a commit of the GitSpace project's repository and branch, into a release on `machineId`, an online enrolled machine; returns at once, progress streams as `deployment` fact events and `deployment.status.launch`. A direct install (`upgrades: 'install'`) refuses worker and frontend targets with `RELEASES_INSTALL_MANAGED`. */
export const deploymentLaunchContract = gitspaceRpc
  .procedure()
  .input(wire.object({ source: LaunchSourceWireCodec, machineId: wire.string, targets: wire.array(ReleaseTargetWireCodec) }))
  .output(LaunchProgressWireCodec)
  .errors({ WorkspaceNotFound: rpcErrors.workspaceNotFound, OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Read the head of the GitSpace project's base branch from its repository now and store it; status serves the stored head. */
export const deploymentCheckCanonicalContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(DeploymentStatusWireCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Stop following a running launch that nothing will finish (its building machine is gone); a later report from that
 * machine still wins. */
export const deploymentDiscardLaunchContract = gitspaceRpc
  .procedure()
  .input(wire.object({ launchId: wire.string }))
  .output(DeploymentStatusWireCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Back to default: every target returns to the default release, applied by the account with no machine. Returns at
 * once; the outcome is `deployment.status.launch`. A direct install refuses it with `RELEASES_INSTALL_MANAGED`. */
export const deploymentBackToDefaultContract = gitspaceRpc
  .procedure()
  .input(wire.object({}))
  .output(DeploymentStatusWireCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Launch the published GitSpace release `tag` to every target by reference: nothing is built; the account records it
 * from the channel and the platform swaps the Worker. Once its Worker runs it is the default release. Returns at once;
 * the outcome is `deployment.status.launch`. A direct install refuses it with `RELEASES_INSTALL_MANAGED`. */
export const deploymentLaunchPublishedContract = gitspaceRpc
  .procedure()
  .input(wire.object({ tag: wire.string }))
  .output(DeploymentStatusWireCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();
/** Launch a release the account holds (`deployment.status.releases`) to `targets`, applied by the account with no
 * machine: nothing is built. One whose record carries a `refusal` is refused before anything changes. A commit of the
 * GitSpace project's branch or a published release launched to every target becomes the default once its Worker runs;
 * anything less is a trial. Returns at once; the outcome is `deployment.status.launch`. A direct install refuses Worker
 * and frontend targets with `RELEASES_INSTALL_MANAGED`. */
export const deploymentLaunchReleaseContract = gitspaceRpc
  .procedure()
  .input(wire.object({ sha: wire.string, targets: wire.array(ReleaseTargetWireCodec) }))
  .output(DeploymentStatusWireCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed })
  .mutation();

/** A workspace's lifecycle state after `after`, bounded; read again on each `environment` live notice. */
/** A workspace's stored lifecycle state; read again on each `environment` live notice. */
export const environmentStateContract = gitspaceRpc.procedure()
  .input(wire.object({ spaceId: wire.string }))
  .output(LifecycleStateCodec)
  .errors({ EnvironmentFailure: rpcErrors.environmentFailure, OperationFailed: rpcErrors.operationFailed }).query();
export const recordIncidentContract = gitspaceRpc.procedure()
  .input(wire.object({ projectId: wire.string, eventId: wire.string, change: wire.serializable((value): value is AgentIncidentChange => AgentIncidentChangeSchema.safeParse(value).success, { id: 'gitspace/agent-incident-change/v1', jsonSchema: AgentIncidentChangeSchema }) }))
  .output(wire.object({ eventId: wire.string }))
  .errors({ OperationFailed: rpcErrors.operationFailed }).mutation();
/** After `after`, a bounded batch: null → [snapshot]; the head → []; else the retained changes, or [resync, snapshot]
 * across a gap. The machine announces each change of an observed resource as a live notice; tabs then read again. */
export const terminalEventsContract = gitspaceRpc.procedure()
  .input(wire.object({ ...terminalPlacementFields, name: wire.nullable(wire.string), after: wire.nullable(StreamCursorCodec) }))
  .output(wire.array(streamCodec(wire.object({ terminals: wire.array(WorkspaceTerminalViewCodec), output: wire.nullable(WorkspaceTerminalOutputCodec) }))))
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();
/** Stream resource of `terminals.events`. It names the machine: each attached machine runs its own terminals. */
export function terminalStreamResource(spaceId: string, machineId: string, name: string | null): string {
  return `terminals:${spaceId}:${machineId}:${name ?? ''}`;
}
/** Live resource of `terminals.live`: one protected terminal's output on the machine running it. */
export function terminalLiveResource(machineId: string, name: string): string {
  return `terminal-live:${machineId}:${name}`;
}
/** Account live resource announced whenever the machine's relay connection or runtime starts: its terminal observers
 * may be gone, so tabs showing its terminals read them again (which restarts the observers). */
export function machineLiveResource(machineId: string): string {
  return `machine:${machineId}`;
}
/** A machine announces only its own resources: its terminals in a workspace, or (no workspace) its own start. */
export function machineAnnouncesResource(machineId: string, workspace: string | null, resource: string): boolean {
  if (workspace === null) return resource === machineLiveResource(machineId);
  return resource.startsWith(terminalStreamResource(workspace, machineId, null)) || resource.startsWith(terminalLiveResource(machineId, ''));
}
/** Safe progress metadata surrounds live-only protected output; completion is distinct from transport loss. */
export const ProtectedTerminalStepCodec = wire.object({
  id: wire.string,
  status: wire.enum(['pending', 'running', 'succeeded', 'failed']),
  exitCode: wire.nullable(wire.number),
});
export type ProtectedTerminalStep = InputOf<typeof ProtectedTerminalStepCodec>;
export const ProtectedTerminalEventCodec = wire.union([
  wire.object({ type: wire.literal('state'), steps: wire.array(ProtectedTerminalStepCodec) }),
  wire.object({ type: wire.literal('output'), data: wire.string }),
  wire.object({ type: wire.literal('complete'), exitCode: wire.number }),
]);
export type ProtectedTerminalEvent = InputOf<typeof ProtectedTerminalEventCodec>;
/** One `terminals.live` read: protected events after the caller's cursor, oldest first, and the cursor to pass next. */
export const ProtectedTerminalBatchCodec = wire.object({ cursor: StreamCursorCodec, events: wire.array(ProtectedTerminalEventCodec) });
export type ProtectedTerminalBatch = InputOf<typeof ProtectedTerminalBatchCodec>;
/** after=null attaches: the current `state` (and `complete` once ended) with the head cursor, never earlier output.
 * After a cursor: the events newer than it, in order. The machine keeps only a bounded tail in memory; a cursor older
 * than that tail receives the current `state` and the tail, and the output in between is gone. */
export const terminalLiveContract = gitspaceRpc.procedure()
  .input(wire.object({ ...terminalPlacementFields, name: wire.string, after: wire.nullable(StreamCursorCodec) }))
  .output(ProtectedTerminalBatchCodec)
  .errors({ OperationFailed: rpcErrors.operationFailed }).query();

export const gitspaceContract = gitspaceRpc.contract({
  runtime: {
    snapshot: runtimeSnapshotContract,
    draft: runtimeDraftContract,
    submit: runtimeSubmitContract,
    cancel: runtimeCancelContract,
    answer: runtimeAnswerContract,
    browserTrust: runtimeBrowserTrustContract,
    watch: runtimeWatchContract,
    session: runtimeSessionContract,
    services: runtimeServicesContract,
    sync: runtimeSyncContract,
    attachment: { cache: { request: runtimeCacheAttachmentRequestContract }, detach: runtimeAttachmentDetachRequestContract },
  },
  machines: listMachinesContract,
  machine: {
    updateNotes: updateMachineNotesContract,
    updateAgentAttach: updateMachineAgentAttachContract,
    createSandbox: createSandboxMachineContract,
    sleep: sleepMachineContract,
    resume: resumeMachineContract,
    destroy: destroyMachineContract,
    remove: removeMachineContract,
    setOwner: setMachineOwnerContract,
    image: { list: listCloudImagesContract, set: setCloudImageContract, retry: retryCloudImageContract, cancel: cancelCloudImageContract, recover: recoverCloudImageContract, defaults: { get: getCloudImageDefaultContract, set: setCloudImageDefaultContract } },
    profiles: {
      list: listMachineProfilesContract, save: saveMachineProfileContract, remove: removeMachineProfileContract,
      propose: proposeMachineProfileContract, approve: approveMachineProfileProposalContract, decline: declineMachineProfileProposalContract, approveForTeam: approveMachineProfileForTeamContract,
      machineDecision: decideMachineProfileOnMachineContract,
    },
  },
  scripts: {
    list: listApprovedScriptsContract,
    get: getApprovedScriptContract,
    approvers: scriptApproversContract,
    review: scriptReviewContract,
    approve: approveScriptContract,
    decline: declineScriptContract,
    requestChanges: requestScriptChangesContract,
    forward: forwardScriptContract,
    revoke: revokeScriptContract,
    edit: editScriptContract,
    standing: scriptStandingContract,
    openFile: openScriptFileContract,
    asks: scriptAsksContract,
    ask: askAboutScriptContract,
    answer: answerScriptAskContract,
  },
  settings: {
    get: getUserSettingsContract,
    git: { get: getGitIdentityContract },
    update: updateUserSettingsContract,
    reserveHandle: reserveUserHandleContract,
    runtime: { get: getRuntimeSettingsContract, set: setRuntimeSettingContract },
    state: settingsStateContract,
    agent: { get: getAgentPreferencesContract, set: setAgentPreferencesContract },
    steps: { get: getFirstStepsContract, set: setFirstStepsContract },
    square: { get: getSquareContract, set: setSquareContract },
    joining: { get: getJoiningContract, set: setJoiningContract },
    sites: { get: getOwnSitesContract, change: changeOwnSitesContract },
  },
  inference: {
    list: inferenceListContract, create: inferenceCreateContract, update: inferenceUpdateContract, delete: inferenceDeleteContract, assign: inferenceAssignContract,
    team: teamInferenceContract, models: modelProvidersContract,
    profile: { create: profileCreateContract, save: profileSaveContract, default: profileDefaultContract, project: profileProjectContract },
    role: { change: roleChangeContract }, assistant: { set: assistantInferenceContract },
  },
  speech: { clip: speechClipContract },
  providers: {
    list: listProvidersContract,
    login: {
      start: startProviderLoginContract,
      events: providerLoginEventsContract,
      respond: respondProviderLoginContract,
      cancel: cancelProviderLoginContract,
    },
    logout: logoutProviderContract,
    account: { disable: disableProviderAccountContract, enable: enableProviderAccountContract, remove: removeProviderAccountContract },
    apiKey: { set: setProviderApiKeyContract },
    keys: { list: listTeamKeysContract, replace: replaceTeamKeyContract, remove: removeTeamKeyContract },
    credits: { enable: enableProviderCreditsContract },
    usage: providerUsageContract,
    serviceUsage: serviceUsageContract,
    models: listAvailableModelsContract,
  },
  credits: {
    view: creditsViewContract,
  },
  personal: {
    providers: {
      list: listPersonalProvidersContract,
      login: { start: startPersonalProviderLoginContract, events: personalProviderLoginEventsContract, respond: respondPersonalProviderLoginContract, cancel: cancelPersonalProviderLoginContract },
      account: { disable: disablePersonalProviderAccountContract, enable: enablePersonalProviderAccountContract, remove: removePersonalProviderAccountContract },
      apiKey: { set: setPersonalProviderApiKeyContract },
      usage: personalProviderUsageContract,
    },
    models: { list: listPersonModelsContract, set: setPersonModelContract },
  },
  devices: { list: listDevicesContract, revoke: revokeDeviceContract },
  people: {
    list: listPeopleContract, get: getPersonContract, setAccountRole: setPersonAccountRoleContract, remove: removePersonContract, presence: listPresenceContract, connections: getPersonConnectionsContract, revoke: revokePersonCredentialContract, notices: listPrincipalNoticesContract, stars: listPersonalStarsContract, setStar: setPersonalStarContract,
    left: { list: listLeftContract, leaveWorkspaces: leaveLeftWorkspacesContract, leaveProject: leaveLeftProjectContract, deleteStored: deleteLeftStoredContract },
    signInLink: createSignInLinkContract, cutOff: cutOffContract, disconnectApps: disconnectAppsContract, news: listTeamNewsContract, clearNews: clearTeamNewsContract,
  },
  bots: { create: createBotContract, update: updateBotContract, reassign: reassignBotContract, secretRequests: { list: listSponsorRequestsContract, decide: decideSponsorRequestContract } },
  board: boardContract,
  waitFor: waitForContract,
  needsYou: { list: listNeedsYouContract, clear: clearNeedsYouNoticesContract, workspaces: readWorkspaceWaitsContract, putOff: putOffWorkspaceContract },
  projects: {
    members: { list: listProjectMembersContract, add: addProjectMemberContract, setRole: setProjectMemberRoleContract, remove: removeProjectMemberContract, join: joinProjectContract, followGitHub: followGitHubRoleContract },
    sites: { get: getProjectSitesContract, put: putProjectSiteContract, decide: decideProjectSiteContract, remove: removeProjectSiteContract, answer: answerSiteQuestionContract },
    testPeople: { get: getTestPeopleContract, change: changeTestPeopleContract },
  },
  projectRoles: { list: listProjectRolesContract, create: createProjectRoleContract, update: updateProjectRoleContract, delete: deleteProjectRoleContract },
  team: {
    onboarding: { get: getOnboardingContract, set: setOnboardingContract, people: listNewcomersContract, remind: remindNewcomerContract },
    name: { set: setTeamNameContract },
    domains: { list: listAllowedDomainsContract, add: addAllowedDomainContract, remove: removeAllowedDomainContract },
    join: { get: getTeamJoinContract, preview: previewTeamJoinContract, set: setTeamJoinContract, keepPeople: keepTeamJoinContract, waiting: listJoinRequestsContract, admit: admitJoinRequestContract, letBack: letBackContract, settle: settleKeptOutContract },
    repositories: { list: teamRepositoriesContract, confirm: confirmRepositoryContract, preview: previewRepositoryChangeContract, decide: decideRepositoryChangeContract },
  },
  invites: { list: listTeamInvitesContract, create: createTeamInviteContract, resend: resendTeamInviteContract, revoke: revokeTeamInviteContract },
  audit: { list: listAuditContract, export: exportAuditContract },
  deployment: { status: deploymentStatusContract, launch: deploymentLaunchContract, checkCanonical: deploymentCheckCanonicalContract, discardLaunch: deploymentDiscardLaunchContract, backToDefault: deploymentBackToDefaultContract, launchPublished: deploymentLaunchPublishedContract, launchRelease: deploymentLaunchReleaseContract },
  secrets: {
    list: listProjectSecretsContract,
    put: putProjectSecretContract,
    delete: deleteProjectSecretContract,
    account: { list: listAccountSecretsContract, put: putAccountSecretContract, delete: deleteAccountSecretContract, grant: grantAccountSecretContract, revoke: revokeAccountSecretContract },
    rule: { get: getSecretRuleContract, set: setSecretRuleContract },
    personal: { list: listPersonalSecretsContract, set: setPersonalSecretContract, delete: deletePersonalSecretContract, rule: { set: setPersonalSecretRuleContract }, asked: askedPersonalSecretsContract, decline: declinePersonalSecretContract },
    bot: { list: listBotSecretsContract, set: setBotSecretContract, delete: deleteBotSecretContract, rule: { set: setBotSecretRuleContract } },
    asks: { list: listSecretAsksContract, set: setSecretAskContract, delete: deleteSecretAskContract, rule: { set: setSecretAskRuleContract }, people: secretAskPeopleContract, waiting: secretAsksWaitingContract, answer: answerSecretAskContract },
    uses: secretUsesContract,
  },
  configuration: { values: { get: getConfigurationValuesContract, put: putConfigurationValueContract, delete: deleteConfigurationValueContract } },
  environment: {
    state: environmentStateContract,
    get: getWorkspaceEnvironmentContract,
    putBundle: putWorkspaceEnvironmentBundleContract,
    setProfile: setWorkspaceEnvironmentProfileContract,
    putValue: putWorkspaceEnvironmentValueContract,
    deleteValue: deleteWorkspaceEnvironmentValueContract,
    approve: approveWorkspaceEnvironmentExecutionContract,
    revokeApproval: revokeWorkspaceEnvironmentApprovalContract,
    runChecks: runWorkspaceEnvironmentChecksContract,
    runPhase: runWorkspaceEnvironmentPhaseContract,
    cancelRun: cancelWorkspaceEnvironmentRunContract,
    runLog: getWorkspaceEnvironmentRunLogContract,
    serviceTokens: getWorkspaceServiceTokensContract,
    mintServiceToken: mintWorkspaceServiceTokenContract,
    rotateServiceTokenKey: rotateWorkspaceServiceTokenKeyContract,
    revokeServiceToken: revokeWorkspaceServiceTokenContract,
    serviceShares: getWorkspaceServiceSharesContract,
    createServiceShare: createWorkspaceServiceShareContract,
    revokeServiceShare: revokeWorkspaceServiceShareContract,
    revisions: {
      list: listEnvironmentRevisionsContract, get: getEnvironmentRevisionContract, save: saveEnvironmentRevisionContract, rollBack: rollBackEnvironmentRevisionContract,
      propose: proposeEnvironmentRevisionContract, approve: approveEnvironmentRevisionContract, decline: declineEnvironmentRevisionContract,
      import: importEnvironmentContract, reimport: reimportEnvironmentContract,
    },
  },
  storageIncidents: { list: storageIncidentsListContract, resume: storageIncidentsResumeContract, pause: storageIncidentsPauseContract, inspect: storageIncidentsInspectContract },
  github: {
    state: githubStateContract,
    app: { start: githubAppStartContract, rotateKey: githubAppRotateKeyContract, remove: githubAppRemoveContract },
    install: { start: githubInstallStartContract },
    request: { cancel: githubRequestCancelContract, record: githubRequestRecordContract },
    installation: { confirm: githubInstallationConfirmContract, uninstall: githubInstallationUninstallContract },
    uninstalled: { dismiss: githubUninstalledDismissContract },
    removed: { clear: githubRemovedClearContract },
    person: { get: githubPersonGetContract, email: githubPersonEmailContract, set: githubPersonSetContract, signIn: githubPersonSignInContract, connect: githubPersonConnectContract, token: { set: githubPersonTokenSetContract }, disconnect: githubPersonDisconnectContract },
    projectAccess: githubProjectAccessContract,
    repositoryAccess: githubRepositoryAccessContract,
    remoteAccess: githubRemoteAccessContract,
  },
  slack: {
    get: slackGetContract,
    credentials: { set: slackCredentialsSetContract },
    install: slackInstallContract,
    disconnect: slackDisconnectContract,
    channels: { set: slackChannelsSetContract, remove: slackChannelsRemoveContract },
    assistantView: { set: slackAssistantViewSetContract },
    model: { set: slackModelSetContract },
    links: { get: slackLinksGetContract },
    link: { preview: slackLinkPreviewContract, confirm: slackLinkConfirmContract, remove: slackLinkRemoveContract },
  },
  assistant: {
    ask: assistantAskContract, wait: assistantWaitContract, browse: assistantBrowseContract,
    chat: {
      read: readChatContract, search: searchChatContract, ask: askChatContract, follow: followChatContract,
      started: startedFromChatContract, delete: deleteChatEntryContract, clear: clearChatContract,
    },
  },
  ghost: { ask: ghostAskContract },
  mcp: {
    connections: {
      list: listMcpConnectionsContract,
      create: createMcpConnectionContract,
      update: updateMcpConnectionContract,
      setEnabled: setMcpConnectionEnabledContract,
      delete: deleteMcpConnectionContract,
      status: getMcpConnectionStatusContract,
      signIn: signInMcpConnectionContract,
      test: testMcpConnectionContract,
    },
    assistant: { get: getAssistantPluginsContract, set: setAssistantPluginContract },
    tools: { list: listPluginToolsContract, call: callPluginToolContract },
    composio: {
      setup: {
        get: getComposioSetupContract,
        put: putComposioSetupContract,
        delete: deleteComposioSetupContract,
      },
      catalog: listComposioPluginCatalogContract,
      authorize: authorizeComposioPluginContract,
      reconnect: reconnectComposioPluginContract,
      refresh: refreshComposioPluginContract,
      tools: listComposioPluginToolsContract,
      updateTools: updateComposioPluginToolsContract,
      disconnect: disconnectComposioPluginContract,
    },
    grants: {
      list: listProjectMcpGrantsContract,
      own: listOwnMcpGrantsContract,
      put: putProjectMcpGrantContract,
      delete: deleteProjectMcpGrantContract,
    },
    discover: discoverProjectMcpToolsContract,
  },
  automations: {
    list: listAutomationsContract,
    create: createAutomationContract,
    update: updateAutomationContract,
    delete: deleteAutomationContract,
    approve: approveAutomationContract,
    settlePaused: settlePausedAutomationContract,
    runNow: runAutomationNowContract,
    cancelRun: cancelAutomationRunContract,
    retryRun: retryAutomationRunContract,
    runs: automationRunsContract,
    test: testAutomationContract,
    events: automationEventsContract,
    authors: automationAuthorsContract,
    runOnEvent: runAutomationOnEventContract,
    link: linkAutomationSubjectContract,
    unlink: unlinkAutomationSubjectContract,
    updateSettings: updateAutomationSettingsContract,
    overview: automationsOverviewContract,
    exceptions: { list: listAutomationExceptionsContract, set: setAutomationExceptionContract },
    codemodeChannels: automationCodemodeChannelsContract,
    codemodeReceipts: automationCodemodeReceiptsContract,
    resetCodemodeChannel: resetAutomationCodemodeChannelContract,
    fireCodemodeTimer: fireAutomationCodemodeTimerContract,
  },
  spaceApi: {
    get: spaceApiGetContract,
    approve: spaceApiApproveContract,
    decline: spaceApiDeclineContract,
    save: spaceApiSaveContract,
    disable: spaceApiDisableContract,
    test: spaceApiTestContract,
    call: spaceApiCallContract,
    act: spaceApiActContract,
    resetChannel: spaceApiResetChannelContract,
    mintOidcToken: spaceApiMintOidcTokenContract,
    rotateOidcKeys: spaceApiRotateOidcKeysContract,
  },
  chatter: {
    watch: chatterWatchContract, post: chatterPostContract, topics: chatterTopicsContract, topicAct: chatterTopicActContract, issues: chatterIssuesContract, fileIssue: chatterFileIssueContract,
    volumes: chatterVolumesContract, setVolume: chatterSetVolumeContract, setProjectMute: chatterSetProjectMuteContract, hearings: chatterHearingsContract, digestPreview: chatterDigestPreviewContract,
  },
  skills: {
    list: listSkillsContract, update: updateSkillContract, library: skillLibraryContract, read: readSkillContract, create: createSkillContract, edit: editSkillContract,
    configure: configureSkillContract, assign: assignSkillContract, delete: deleteSkillContract,
  },
  inspector: {
    view: inspectorViewContract,
    transcript: inspectorTranscriptContract,
    transcriptPage: inspectorTranscriptPageContract,
    transcriptContent: inspectorTranscriptContentContract,
    availability: inspectorAvailabilityContract,
    overview: inspectorOverviewContract,
    goal: {
      put: inspectorPutGoalContract,
      attachEvidence: inspectorAttachRequirementEvidenceContract,
    },
    requirement: {
      setAcceptance: inspectorSetRequirementAcceptanceContract,
    },
    workflow: {
      put: inspectorPutWorkflowContract,
      waiveGate: inspectorWaiveWorkflowGateContract,
    },
    rubric: {
      put: inspectorPutRubricContract,
      appendJudgment: inspectorAppendRubricJudgmentContract,
    },
    journal: {
      list: inspectorJournalContract,
      startPhase: inspectorStartJournalPhaseContract,
      endPhase: inspectorEndJournalPhaseContract,
      append: inspectorAppendJournalEntryContract,
    },
    traces: {
      bootstrap: inspectorTracesBootstrapContract,
      list: inspectorTracesListContract,
      get: inspectorTracesGetContract,
      attach: inspectorTracesAttachContract,
    },
    guide: {
      put: inspectorPutChangeGuideContract,
      putSection: inspectorPutChangeGuideSectionContract,
      removeSection: inspectorRemoveChangeGuideSectionContract,
      moveSection: inspectorMoveChangeGuideSectionContract,
      markSectionRead: inspectorMarkGuideSectionReadContract,
      diff: inspectorGuideDiffContract,
      revisions: inspectorGuideRevisionsContract,
      get: inspectorGetGuideContract,
      shares: { list: inspectorListGuideSharesContract, create: inspectorCreateGuideShareContract, revoke: inspectorRevokeGuideShareContract },
    },
    review: {
      list: inspectorReviewThreadsContract,
    },
    repository: {
      tree: inspectorRepositoryTreeContract,
      treePage: inspectorRepositoryTreePageContract,
      status: inspectorRepositoryStatusContract,
      file: inspectorRepositoryFileContract,
      diff: inspectorRepositoryDiffContract,
    },
    resources: { read: inspectorReadResourceContract, readPage: inspectorReadResourcePageContract },
    artifacts: {
      read: inspectorReadArtifactContract, write: inspectorWriteArtifactContract, import: inspectorImportArtifactContract,
      uploadBegin: inspectorBeginArtifactUploadContract, uploadChunk: inspectorUploadArtifactChunkContract,
      uploadCommit: inspectorCommitArtifactUploadContract, uploadAbort: inspectorAbortArtifactUploadContract,
      readPage: inspectorReadArtifactPageContract, file: inspectorArtifactFileContract, versions: inspectorArtifactVersionsContract,
      list: inspectorListArtifactsContract, copyToProject: inspectorCopyArtifactsContract, delete: inspectorDeleteArtifactsContract,
      shares: { list: inspectorListArtifactSharesContract, create: inspectorCreateArtifactShareContract, revoke: inspectorRevokeArtifactShareContract },
    },
  },
  project: {
    list: listProjectsContract,
    create: createProjectContract,
    ensureGitSpace: ensureGitSpaceProjectContract,
    archive: archiveProjectContract,
    restore: restoreProjectContract,
    setBaseBranch: setProjectBaseBranchContract,
    setRepository: setProjectRepositoryContract,
    repositoryChange: projectRepositoryChangeContract,
    withdrawRepositoryChange: withdrawRepositoryChangeContract,
    uncommittedFiles: projectUncommittedFilesContract,
    updateBase: updateProjectBaseContract,
    resetBase: resetProjectBaseContract,
    seed: projectSeedContract,
    seedOperation: projectSeedOperationContract,
    remote: { refresh: refreshProjectRemoteContract, branches: projectOriginBranchesContract, checkInterval: projectOriginCheckContract, setCheckInterval: setProjectOriginCheckContract, setFollowRewrites: setProjectFollowRewritesContract, setAutoUpdateBase: setProjectAutoUpdateBaseContract },
    delete: deleteProjectContract,
    operation: projectOperationContract,
    operations: { retry: retryProjectOperationContract, dismiss: dismissProjectOperationContract },
  },
  space: {
    view: spaceViewContract,
  },
  workspace: {
    create: createWorkspaceContract,
    retryCreate: retryCreateWorkspaceContract,
    archive: archiveWorkspaceContract,
    restore: restoreWorkspaceContract,
    delete: deleteWorkspaceContract,
    setRelations: setWorkspaceRelationsContract,
    leaveStack: leaveStackContract,
    disbandStack: disbandStackContract,
    undoStackChange: undoStackChangeContract,
    rename: renameWorkspaceContract,
    openWith: openWorkspaceWithContract,
    pin: pinWorkspaceContract,
    stackStatus: stackStatusContract,
    search: searchWorkspacesContract,
    peek: workspacePeekContract,
    saves: { list: listWorkspaceSavesContract, read: readWorkspaceSavesContract },
    handle: {
      read: readWorkspaceHandleContract, claim: claimWorkspaceHandleContract, release: releaseWorkspaceHandleContract, ask: askWorkspaceHandleContract, decide: decideWorkspaceHandleContract,
      takeOver: takeOverWorkspaceHandleContract, assign: assignWorkspaceHandleContract,
    },
    notes: {
      list: listWorkspaceNotesContract, add: addWorkspaceNoteContract, edit: editWorkspaceNoteContract, delete: deleteWorkspaceNoteContract,
      reply: replyWorkspaceNoteContract, dismiss: dismissWorkspaceNoteContract, include: includeWorkspaceNoteContract, takeBack: takeBackWorkspaceNoteContract,
    },
    data: { list: listWorkspaceDataContract, putBack: putBackWorkspaceDataContract },
    review: { list: listWorkspaceReviewsContract, get: getWorkspaceReviewContract, since: sinceWorkspaceReviewContract, owners: ownersWorkspaceReviewContract, ask: askWorkspaceReviewContract, mark: markWorkspaceReviewContract, github: reviewOnGitHubContract },
  },
  terminals: {
    events: terminalEventsContract,
    live: terminalLiveContract,
    list: listWorkspaceTerminalsContract,
    create: createWorkspaceTerminalContract,
    read: readWorkspaceTerminalContract,
    send: sendWorkspaceTerminalContract,
    stop: stopWorkspaceTerminalContract,
  },
  mail: {
    config: gitspaceRpc.procedure().input(wire.object({})).output(MailConfigViewCodec).errors(mailRpcErrors).query(),
    contacts: {
      list: gitspaceRpc.procedure()
        .input(wire.object({ projectId: wire.optional(wire.nullable(wire.string)) }))
        .output(wire.object({ account: wire.array(MailContactRuleCodec), project: wire.array(MailContactRuleCodec) }))
        .errors(mailRpcErrors).query(),
      upsert: gitspaceRpc.procedure()
        .input(wire.object({
          scope: wire.enum(MAIL_SCOPES),
          projectId: wire.optional(wire.nullable(wire.string)),
          id: wire.optional(wire.string),
          pattern: wire.string,
          label: wire.string,
          direction: wire.enum(MAIL_DIRECTIONS),
          requireAuth: wire.optional(wire.boolean),
        }))
        .output(wire.object({ contact: MailContactRuleCodec }))
        .errors(mailRpcErrors).mutation(),
      remove: gitspaceRpc.procedure()
        .input(wire.object({
          scope: wire.enum(MAIL_SCOPES),
          projectId: wire.optional(wire.nullable(wire.string)),
          id: wire.string,
        }))
        .output(wire.object({ removed: wire.boolean }))
        .errors(mailRpcErrors).mutation(),
    },
    addresses: {
      list: gitspaceRpc.procedure()
        .input(wire.object({ projectId: wire.string, workspaceId: wire.string }))
        .output(wire.object({ domain: wire.nullable(wire.string), addresses: wire.array(MailAddressCodec) }))
        .errors(mailRpcErrors).query(),
      create: gitspaceRpc.procedure()
        .input(wire.object({ projectId: wire.string, workspaceId: wire.string, label: wire.optional(wire.string), domain: wire.optional(wire.string) }))
        .output(wire.object({ address: MailAddressCodec }))
        .errors(mailRpcErrors).mutation(),
      close: gitspaceRpc.procedure()
        .input(wire.object({ projectId: wire.string, workspaceId: wire.string, addressId: wire.string }))
        .output(wire.object({ closed: wire.boolean }))
        .errors(mailRpcErrors).mutation(),
    },
    messages: {
      list: gitspaceRpc.procedure()
        .input(wire.object({
          projectId: wire.string,
          workspaceId: wire.string,
          folder: wire.optional(wire.enum(MAIL_FOLDERS)),
          addressId: wire.optional(wire.string),
          tag: wire.optional(wire.string),
          query: wire.optional(wire.string),
          limit: wire.optional(wire.number),
        }))
        .output(wire.object({ messages: wire.array(MailMessageSummaryCodec) }))
        .errors(mailRpcErrors).query(),
      read: gitspaceRpc.procedure()
        .input(wire.object({
          projectId: wire.string,
          workspaceId: wire.string,
          messageId: wire.string,
          includeRaw: wire.optional(wire.boolean),
        }))
        .output(wire.object({ message: MailMessageDetailCodec }))
        .errors(mailRpcErrors).query(),
      send: gitspaceRpc.procedure()
        .input(wire.object({
          projectId: wire.string,
          workspaceId: wire.string,
          from: wire.optional(wire.string),
          to: wire.array(wire.string),
          cc: wire.optional(wire.array(wire.string)),
          bcc: wire.optional(wire.array(wire.string)),
          subject: wire.string,
          text: wire.optional(wire.string),
          html: wire.optional(wire.string),
          attachments: wire.optional(wire.array(wire.object({ driveUrl: wire.string, filename: wire.optional(wire.string) }))),
        }))
        .output(wire.object({ message: MailMessageSummaryCodec }))
        .errors(mailRpcErrors).mutation(),
      saveAttachment: gitspaceRpc.procedure()
        .input(wire.object({
          projectId: wire.string,
          workspaceId: wire.string,
          messageId: wire.string,
          attachmentId: wire.string,
          drivePath: wire.optional(wire.string),
        }))
        .output(wire.object({ driveUrl: wire.string, filename: wire.string, mimeType: wire.string, size: wire.number }))
        .errors(mailRpcErrors).mutation(),
    },
    blocked: {
      list: gitspaceRpc.procedure()
        .input(wire.object({
          projectId: wire.string,
          workspaceId: wire.string,
          addressId: wire.optional(wire.string),
          limit: wire.optional(wire.number),
        }))
        .output(wire.object({ blocked: wire.array(MailBlockedEntryCodec) }))
        .errors(mailRpcErrors).query(),
      dismiss: gitspaceRpc.procedure()
        .input(wire.object({ projectId: wire.string, workspaceId: wire.string, id: wire.string }))
        .output(wire.object({ dismissed: wire.boolean }))
        .errors(mailRpcErrors).mutation(),
    },
  },
  incidents: { record: recordIncidentContract },
});
