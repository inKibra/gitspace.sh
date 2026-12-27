import { z } from 'zod';
import type { InputOf } from 'result-rpc';
import { streamCursorSchema, streamEventSchema } from '@gitspace/protocol-sync';
import { cloudProjectOperationSchema, cloudProjectSummarySchema, cloudWorkspaceDefinitionSchema } from './project-authority.js';
import { WORK_WORDS_MAX, WorkspaceGoalSummarySchema, WorkspaceRelationsSchema, WorkspaceStatusSummarySchema, WorkspaceTodoSchema, WorkspaceWaitingSchema, type WaitingItem } from '@gitspace/protocol-workspace';
import { RuntimeMachineOutOfStepSchema } from '@gitspace/protocol-runtime';
import { missingSecret } from '@gitspace/protocol-environment';
import { FleetMachineViewCodec, SpacePlacementViewCodec, type SpacePlacementView } from './rpc-contract.js';
import { DEFAULT_PROJECT_ROLES, isProjectAction, type ProjectAction } from './teams.js';
import { botQuestionAudience } from './bots.js';

export type FleetMachineDefinition = InputOf<typeof FleetMachineViewCodec>;
/** A project an Admin is not in, as the Admin sees it (TEAMS-DESIGN Q15): its name and its member count, nothing more. */
export const joinableProjectSchema = z.object({ projectId: z.string().min(1), name: z.string(), memberCount: z.number().int().nonnegative() });
export type JoinableProject = z.infer<typeof joinableProjectSchema>;
/** The viewer's project role in a directory project, for disabled controls and refusal text (`whyProject`): an Owner's
 * is Lead. `allowed` keeps only the project actions this build knows. */
export const directoryProjectRoleSchema = z.object({
  id: z.string().min(1), name: z.string(),
  allowed: z.array(z.string()).transform((actions) => actions.filter(isProjectAction)),
});
/** A tab's directory holds only the projects its person sees: every project for an Owner, their projects for anyone
 * else. `joinable` is present only for an Admin. A project's `viewerRole` is absent from workers before it. */
export const accountDirectorySnapshotSchema = z.object({
  projects: z.array(cloudProjectSummarySchema.extend({ viewerRole: directoryProjectRoleSchema.optional() })),
  /** `cloudRuntime`: the workspace lives in its cloud runtime (machines only cache it), so legacy placements do not describe it.
   * `relations`: what it is stacked on, waits on and is related to, as its project holds them; null while the directory
   * does not know them (its project's entry was stored before entries carried them, as in copies saved then).
   * `outOfStep`: its attached machines whose copy fails to sync; absent when none does, and from a worker before it. */
  workspaces: z.array(cloudWorkspaceDefinitionSchema.extend({ cloudRuntime: z.boolean().default(false), relations: WorkspaceRelationsSchema.nullable().default(null), attachedMachineIds: z.array(z.string()).optional(), outOfStep: z.array(RuntimeMachineOutOfStepSchema).optional() })),
  placements: z.array(z.custom<SpacePlacementView>((value) => SpacePlacementViewCodec.decode(value).ok)),
  machines: z.array(z.custom<FleetMachineDefinition>((value) => FleetMachineViewCodec.decode(value).ok)),
  projectRevisions: z.record(z.string(), streamCursorSchema),
  /** Each project's operations its views show: running, failed until dismissed, finished within minutes. */
  operations: z.array(cloudProjectOperationSchema).default([]),
  joinable: z.array(joinableProjectSchema).optional(),
});
export type AccountDirectorySnapshot = z.infer<typeof accountDirectorySnapshotSchema>;
export const accountDirectoryEventSchema = streamEventSchema(accountDirectorySnapshotSchema)
  .refine((event) => event.resource === 'account-directory', 'Unexpected directory resource');
/** Directory messages on the account socket: the whole directory once when the socket opens, then only the slice
 * that changed (the project list, the machines, or one project's workspaces and placements). */
export const accountDirectoryMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('directory'), snapshot: accountDirectorySnapshotSchema }),
  z.object({ type: z.literal('directory.projects'), projects: accountDirectorySnapshotSchema.shape.projects, joinable: accountDirectorySnapshotSchema.shape.joinable }),
  z.object({ type: z.literal('directory.machines'), machines: accountDirectorySnapshotSchema.shape.machines }),
  /** `revision` null: the project left the directory. */
  z.object({ type: z.literal('directory.project'), projectId: z.string().min(1), revision: streamCursorSchema.nullable(), workspaces: accountDirectorySnapshotSchema.shape.workspaces, placements: accountDirectorySnapshotSchema.shape.placements, operations: accountDirectorySnapshotSchema.shape.operations }),
]);
export type AccountDirectoryMessage = z.infer<typeof accountDirectoryMessageSchema>;

/** The slices of a directory, by key; the socket object sends a slice whose content changed. */
export function accountDirectorySlices(snapshot: AccountDirectorySnapshot): Map<string, AccountDirectoryMessage> {
  const slices = new Map<string, AccountDirectoryMessage>([
    ['projects', { type: 'directory.projects', projects: snapshot.projects, ...(snapshot.joinable ? { joinable: snapshot.joinable } : {}) }],
    ['machines', { type: 'directory.machines', machines: snapshot.machines }],
  ]);
  for (const [projectId, revision] of Object.entries(snapshot.projectRevisions)) {
    slices.set(`project:${projectId}`, { type: 'directory.project', projectId, revision,
      workspaces: snapshot.workspaces.filter(workspace => workspace.projectId === projectId), placements: snapshot.placements.filter(placement => placement.projectId === projectId),
      operations: snapshot.operations.filter(operation => operation.projectId === projectId) });
  }
  return slices;
}

/** The directory after one message; a slice before the first whole directory changes nothing. */
export function applyAccountDirectoryMessage(current: AccountDirectorySnapshot | null, message: AccountDirectoryMessage): AccountDirectorySnapshot | null {
  if (message.type === 'directory') return message.snapshot;
  if (!current) return null;
  if (message.type === 'directory.projects') return { ...current, projects: message.projects, joinable: message.joinable };
  if (message.type === 'directory.machines') return { ...current, machines: message.machines };
  const { [message.projectId]: _previous, ...revisions } = current.projectRevisions;
  return {
    ...current,
    workspaces: [...current.workspaces.filter(workspace => workspace.projectId !== message.projectId), ...message.workspaces],
    placements: [...current.placements.filter(placement => placement.projectId !== message.projectId), ...message.placements],
    operations: [...current.operations.filter(operation => operation.projectId !== message.projectId), ...message.operations],
    projectRevisions: message.revision === null ? revisions : { ...revisions, [message.projectId]: message.revision },
  };
}

/** Characters of what a person last wrote in a workspace. */
export const WORKSPACE_WORDS_MAX = 200;
/** What a person last wrote in a workspace themselves: who, and their words as one line. */
export const workspaceWordsSchema = z.object({ by: z.string().min(1), text: z.string().min(1).max(WORKSPACE_WORDS_MAX) });
export type WorkspaceWords = z.infer<typeof workspaceWordsSchema>;
/** What a workspace's main agent has done. `outcome`: what came out of its last turn, in one sentence; null while it
 * works, and where its last message has no such sentence. `repliedAt`: when it wrote its latest message. */
export const workspaceWorkSchema = z.object({ outcome: z.string().max(WORK_WORDS_MAX).nullable(), repliedAt: z.iso.datetime().nullable(), todo: WorkspaceTodoSchema.nullable() });
export type WorkspaceWork = z.infer<typeof workspaceWorkSchema>;
/** The newest picture made in a workspace, on its drive (`isWorkPicture`); `at`: when it was written. */
export const workspacePictureSchema = z.object({ url: z.string().min(1).max(2_048), hash: z.string().min(1), size: z.number().int().nonnegative(), at: z.iso.datetime() });
export type WorkspacePicture = z.infer<typeof workspacePictureSchema>;
/** What GitHub says of an open pull request beside its state. `checks`: the head commit's checks and statuses that count,
 * skipped and neutral ones left out. `conflicts`: with its base; null while GitHub works that out. `review`: what
 * people's latest reviews come to; a bot's never counts. */
export const pullRequestFactsSchema = z.object({
  checks: z.object({ passed: z.number().int().nonnegative(), total: z.number().int().nonnegative() }), conflicts: z.boolean().nullable(), review: z.enum(['none', 'approved', 'changes']),
  base: z.string(), files: z.number().int().nonnegative(), added: z.number().int().nonnegative(), removed: z.number().int().nonnegative(),
});
export type PullRequestFacts = z.infer<typeof pullRequestFactsSchema>;
/** Open pull requests a workspace's row carries, the newest link first. */
export const WORKSPACE_PULLS_MAX = 5;
/** `repository`: its `owner/name`, present when the project has more than one. */
export const workspacePullSchema = pullRequestFactsSchema.extend({ number: z.number().int().positive(), repository: z.string().optional(), title: z.string().max(200), draft: z.boolean() });
export type WorkspacePull = z.infer<typeof workspacePullSchema>;
/** Characters of a workspace's last-message preview. */
export const WORKSPACE_PREVIEW_MAX = 160;
/** One workspace's status row, sent on the directory socket when it changes. `preview`: its main agent's latest message
 * as one line of plain text (`messagePreview`: no Markdown, a block as its kind and title); null before the first one
 * and in rows stored before previews. `waiting`: every open item of the workspace (the Inbox's rows and Needs you);
 * null in rows stored or sent before it. `goal`: its goal for the board's cards, null without a goal (and before
 * goals reached the row). */
export const workspaceStatusRowSchema = z.object({
  projectId: z.string().min(1), workspaceId: z.string().min(1), status: WorkspaceStatusSummarySchema, preview: z.string().max(WORKSPACE_PREVIEW_MAX).nullable().default(null),
  /** Null before anybody wrote there, and in rows stored or sent before it. */
  asked: workspaceWordsSchema.nullable().default(null),
  /** The title of its Review Guide; null without one, and until the next revision of one written before this. */
  guide: z.string().max(WORKSPACE_WORDS_MAX).nullable().default(null),
  waiting: WorkspaceWaitingSchema.nullable().default(null), goal: WorkspaceGoalSummarySchema.nullable().default(null),
  /** Null in rows stored or sent before it. */
  work: workspaceWorkSchema.nullable().default(null),
  /** Null without one, and until the first one written since rows carry it. */
  picture: workspacePictureSchema.nullable().default(null),
  /** The open pull requests linked to it, once read by a release that sends them here; a merged or closed one leaves. */
  pulls: z.array(workspacePullSchema).max(WORKSPACE_PULLS_MAX).default([]),
  /** When its activity (the status color) or what it waits on last changed; null in rows stored or sent before it. */
  since: z.iso.datetime().nullable().default(null),
  /** The principals holding its handle, oldest first; absent when it is free, and in rows sent before handles. */
  holders: z.array(z.string().min(1)).min(1).optional(),
});
export type WorkspaceStatusRow = z.infer<typeof workspaceStatusRowSchema>;
/** `statuses`: every row, once per socket open; `status`: one row that changed. */
export const workspaceStatusMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('statuses'), rows: z.array(workspaceStatusRowSchema) }),
  workspaceStatusRowSchema.extend({ type: z.literal('status') }),
]);

/** Who reads an open item: the principal, their role in the item's project (`viewerRole`; undefined from a worker
 * before roles on the directory, which allows every action and leaves the server to decide), and each bot on the
 * account to its sponsor, null while it is blocked. */
export interface WaitingReader {
  readonly principalId: string;
  readonly role: { readonly id: string; readonly allowed: readonly ProjectAction[] } | undefined;
  readonly sponsors: ReadonlyMap<string, string | null>;
}

/** Whether an open item is addressed to `reader` at `now` (TEAMS-DESIGN §6, §10, Q-H11, Q-H13, Q12, Q-B5): an approval
 * to every reader (its own rows address it by role); a plan only to those whose role may move it to Work; a setup step
 * that lacks a secret also to those whose role may save it, whoever holds the workspace; any other item to its
 * workspace's holders. On a free workspace it goes to the roles that may assign holders, but a question an automation's
 * message led to, to whoever set the automation up, while they are there. In a workspace only bots hold, a plan goes to
 * every member whose role may move it to Work, and any other item goes to the bots' sponsors at once and to the
 * project's Leads 30 minutes after it was asked (the bots' MCP sessions have it too). Addressing reads the live holders,
 * so a new holder inherits the open items. */
export function waitingItemAddressed(reader: WaitingReader, row: Pick<WorkspaceStatusRow, 'holders'>, item: WaitingItem, now: number): boolean {
  const allows = (action: ProjectAction) => !reader.role || reader.role.allowed.includes(action);
  if (item.kind === 'setup-failed' && missingSecret(item.title) !== null && allows('secrets.edit')) return true;
  if (item.kind === 'lifecycle-approval') return true;
  // A script's version is addressed by its own Needs-you row, raised for whoever could approve it.
  if (item.kind === 'script') return false;
  if (item.kind === 'plan' && !allows('phase.code')) return false;
  if (!row.holders) return item.kind === 'ask' && item.automation?.setUpBy ? item.automation.setUpBy === reader.principalId : allows('workspace.assign');
  if (row.holders.includes(reader.principalId)) return true;
  if (row.holders.length === 0 || !row.holders.every(holder => reader.sponsors.has(holder))) return false;
  if (item.kind === 'plan') return true;
  if (row.holders.some(holder => reader.sponsors.get(holder) === reader.principalId)) return true;
  const leads = botQuestionAudience(item.since === null ? now : Date.parse(item.since), now).includes('leads');
  return leads && reader.role?.id === DEFAULT_PROJECT_ROLES.lead.id;
}
