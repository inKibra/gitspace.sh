import { z } from 'zod';
import { RuntimeIdentitySchema, RuntimeJsonSchema, RuntimePlanStepSchema, RuntimeQuestionSchema } from './base.js';
import type { AgentFailure, SessionActivity } from '@gitspace/protocol-agent';
import { SessionHistoryPageSchema, SessionHistoryPageRequestSchema } from '@gitspace/protocol-agent';
import { transcriptPageRequestSchema, transcriptContentRequestSchema, transcriptPageSchema, transcriptContentPageSchema } from '@gitspace/blocks';
import { SessionUsageReportSchema } from './usage.js';
import { RuntimeBrowserStatusSchema, RuntimeBrowserArtifactPageSchema, RuntimeBrowserOverviewSchema, RuntimeBrowserPreviewSchema, RuntimeBrowserCaptureViewSchema } from './browser.js';
import { RuntimeBrowserConnectedTabSchema, RuntimeBrowserShareExpirySchema, RuntimeBrowserShareSchema } from './browser-share.js';
import { RuntimeBrowserCommentAnchorSchema, RuntimeBrowserCommentPageSchema, RuntimeBrowserCommentSourceSchema, RuntimeBrowserCommentStatusSchema, RuntimeBrowserCommentTextSchema, RuntimeBrowserCommentThreadSchema, RuntimeBrowserCommentThreadViewSchema } from './browser-comments.js';
import { RuntimeBrowserCaptureShareExpirySchema, RuntimeBrowserCaptureShareSchema } from './browser-capture-share.js';
import { COMMENT_LOOKUP_FILES, CommentAnchorSchema, CommentIdSchema, CommentLookupSchema, CommentNoteSchema, CarriedCommentSchema, IncludedNoteSchema, MESSAGE_NOTES_MAX, OPEN_DOCUMENT_KINDS, STAGED_ANSWERS_MAX, STAGED_COMMENTS_MAX, SentAnswerSchema } from './comments.js';
import { PROMPT_ATTACHMENTS_MAX, PromptAttachmentSchema } from './chat-attachments.js';
export { SessionUsageReportSchema, ServiceUsageSchema, UsageTotalsSchema, type SessionUsageReport, type ServiceUsage, type UsageTotals } from './usage.js';
import { StoredModelSchema } from './model-providers.js';

export const ModelSelectionIntentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('default') }),
  /** `fallback` roles are tried in order when `role` is not set in the profile; an unset chain ends at Default. */
  z.object({ kind: z.literal('role'), role: z.string().min(1), fallback: z.array(z.string().min(1)).optional() }),
  z.object({ kind: z.literal('explicit'), ...StoredModelSchema.shape }),
]);
export type ModelSelectionIntent = z.infer<typeof ModelSelectionIntentSchema>;

export const PendingAskAnswerSchema = z.object({ id: z.string().describe('The question answered.'), selectedOptions: z.array(z.string()).readonly().describe('Labels of the options chosen.'), customInput: z.string().nullable().describe('A written answer; null for none.') });
export type PendingAskAnswer = z.infer<typeof PendingAskAnswerSchema>;
export const PendingAskSchema = z.object({ id: z.string(), source: z.enum(['ask-tool', 'gitspace']), links: z.array(z.object({ label: z.string(), uri: z.string() })), questions: z.array(z.object({ id: z.string(), question: z.string(), header: z.string().nullable(), options: z.array(z.object({ label: z.string(), description: z.string().nullable(), preview: z.string().nullable() })), multi: z.boolean(), recommended: z.number().nullable(), written: z.boolean() })) });
/** A conversation's plan: the approved one in effect, or, before any approval, the latest proposal. `revision` counts approvals. */
export const SessionPlanSchema = z.object({ status: z.enum(['proposed', 'approved', 'rejected']), revision: z.number().int().nonnegative(), summary: z.string(), steps: z.array(RuntimePlanStepSchema) });
export const SessionControlSchema = z.object({
  sessionId: z.string(), inference: z.object({ profileId: z.string(), profileName: z.string(), profileRevision: z.number(), assignmentRevision: z.number() }).optional(),
  /** `when`: when agents use the role, as the profile says. */
  role: z.string().nullable(), roleLabel: z.string().nullable(), roles: z.array(z.object({ id: z.string(), label: z.string(), provider: z.string(), model: z.string(), thinking: z.string().nullable(), current: z.boolean(), when: z.string().optional() })),
  provider: z.string().nullable(), models: z.array(z.object({ provider: z.string(), id: z.string(), name: z.string(), contextWindow: z.number().nullable(), unavailable: z.object({ until: z.string(), reason: z.string() }).nullable().default(null) })), model: z.string().nullable(), thinking: z.string().nullable(), fastMode: z.boolean(), planMode: z.boolean(),
  context: z.object({ tokens: z.number(), contextWindow: z.number(), percent: z.number() }).nullable(), cost: z.number(),
  /** `planStep`: the plan step a task completes; absent on tasks of the agent's own list and from older runtimes. */
  todos: z.array(z.object({ name: z.string(), tasks: z.array(z.object({ content: z.string(), status: z.enum(['pending', 'in_progress', 'completed', 'abandoned', 'blocked']), blocker: z.string().nullable(), planStep: z.string().optional() })) })),
  queue: z.object({ steering: z.array(z.string()), followUp: z.array(z.string()) }), historyAnchorId: z.string().nullable(), history: z.array(z.object({ entryId: z.string(), text: z.string() })),
  goal: z.object({ id: z.string(), status: z.enum(['active', 'paused', 'budget-limited', 'complete', 'dropped']), objective: z.string(), tokenBudget: z.number().nullable(), tokensUsed: z.number(), timeUsedSeconds: z.number() }).nullable(), pendingAsk: PendingAskSchema.nullable(),
  /** Absent from runtimes older than plans with steps. */
  plan: SessionPlanSchema.nullable().optional(),
  /** Who paid the conversation's latest model request (TEAMS-DESIGN §7): `principalId` is the person whose own account
   * paid, null for the profile's; null before any request. Absent from runtimes older than people's own accounts. */
  payer: z.object({ provider: z.string(), principalId: z.string().nullable() }).nullable().optional(),
});
export type SessionControlView = z.infer<typeof SessionControlSchema>;
export const AgentDefinitionSchema = z.object({ name: z.string(), description: z.string(), source: z.string(), path: z.string(), editable: z.boolean(), content: z.string(), revision: z.string(), modelSelectors: z.array(z.string()), role: z.string().nullable(), provider: z.string().nullable(), model: z.string().nullable(), thinking: z.string().nullable().default(null), selection: z.enum(['definition', 'settings']), tools: z.array(z.string()), spawns: z.string().nullable() });
// requestedName is absent in older records; null records an omitted spawn name
// without replacing the unique address used for parent/sibling messaging.
export const RuntimeSubagentRecordSchema = z.object({ parentId: z.string(), name: z.string(), requestedName: z.string().nullable().optional(), attemptId: z.string(), definition: AgentDefinitionSchema.nullable(), selection: ModelSelectionIntentSchema, role: z.string().nullable(), thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).nullable(), tools: z.array(z.string()), model: StoredModelSchema.nullable() });
export type RuntimeSubagentRecord = z.infer<typeof RuntimeSubagentRecordSchema>;
export const AgentDefinitionDiagnosticSchema = z.object({ name: z.string(), winnerPath: z.string(), ignoredPath: z.string() });
export const AgentSetupSchema = z.object({ sessionId: z.string(), agents: z.array(AgentDefinitionSchema), diagnostics: z.array(AgentDefinitionDiagnosticSchema).optional(), definitionErrors: z.array(z.object({ path: z.string(), message: z.string() })).optional() });
/** `continue`: runs the conversation again from its context as it is, without a message (pi's continue submission). */
const simple = ['control', 'agentSetup', 'historyAnchorId', 'usage', 'persist', 'handoff', 'resume', 'continue', 'stop', 'clearQueue', 'reloadSettings', 'instructionsChanged', 'inferenceChanged'] as const;
/** A decision a person staged in the composer, sent with their prompt: once the prompt is in the conversation, the
 * workspace journal records it as a `decision` entry citing that message. `title`: what was decided (the question, or
 * the choice itself when there is none); `choice`: the option chosen; `sectionId`: the Review Guide section it belongs
 * to; `payload`: the block's data for the choice. */
export const RuntimeMessageDecisionSchema = z.object({
  title: z.string().trim().min(1).max(512), choice: z.string().trim().min(1).max(512).optional(),
  sectionId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u).optional(), payload: RuntimeJsonSchema.optional(),
}).strict();
export type RuntimeMessageDecision = z.infer<typeof RuntimeMessageDecisionSchema>;
/** A staged choice's data in a sent message: the `~~~json` block right under its "Decided: …", "Answered: …",
 * "Review batch: …", "Message: …", "Comment on …" or "Answer to …" line. The agent reads it; anything shown to people
 * replaces each match with `$1`, the line alone. */
export const STAGED_CHOICE_DATA = /^((?:(?:Decided|Answered|Review batch|Message): |Comment on |Answer to )[^\n]*)\n~~~json\n[\s\S]*?\n~~~$/gmu;
/**
 * What became of an input a caller submitted with a request id, followed through the turns its questions' answers start
 * (an answered or dismissed question's event is its conversation's next input, `question-closed:<question id>`).
 * `requestId`: the input the run is at now. `state`:
 * - `missing`: the conversation took no input with that request id;
 * - `queued`: waiting for the conversation's turn before it to end, or for the event of an answer to be taken;
 * - `running`: its turn runs;
 * - `waiting`: its turn ended asking `question`, which is open (`text` is the reply that asked);
 * - `finished`: its turn ended with nothing open (`text` is the reply);
 * - `failed`: its turn ended without a reply (`text` says why);
 * - `stopped`: a person stopped it before it finished, or took it back before it ran.
 */
export const RuntimeRunSchema = z.object({
  conversationId: z.string(),
  requestId: z.string(),
  state: z.enum(['missing', 'queued', 'running', 'waiting', 'finished', 'failed', 'stopped']),
  text: z.string().nullable(),
  question: RuntimeQuestionSchema.nullable(),
});
export type RuntimeRun = z.infer<typeof RuntimeRunSchema>;
export const RuntimeSessionCommandSchema = z.union([
  z.object({ type: z.literal('browserStatus'), machineId: z.string().optional() }),
  z.object({ type: z.literal('browserRevoke'), machineId: z.string().optional(), groupId: z.string().uuid() }),
  z.object({ type: z.literal('browserReconcile'), machineId: z.string(), recordId: z.string() }),
  z.object({ type: z.literal('browserDiscard'), machineId: z.string(), recordId: z.string() }),
  z.object({ type: z.literal('browserOverview') }),
  z.object({ type: z.literal('browserPreview'), groupId: z.string().uuid(), targetId: z.string().min(1).max(256) }),
  z.object({ type: z.literal('browserCaptures') }),
  z.object({ type: z.literal('browserCaptureStart'), groupId: z.string().uuid(), targetId: z.string().min(1).max(256) }),
  z.object({ type: z.literal('browserCaptureStop'), captureId: z.string().uuid() }),
  /** Capture share links (`browser-capture-share.ts`): the workspace's capture shares; share a saved capture; end one. */
  z.object({ type: z.literal('browserCaptureShares') }),
  z.object({ type: z.literal('browserCaptureShareCreate'), captureId: z.string().uuid(), comment: z.boolean(), expiresInMinutes: RuntimeBrowserCaptureShareExpirySchema }),
  z.object({ type: z.literal('browserCaptureShareRevoke'), captureShareId: z.string().uuid() }),
  /** Share links (`browser-share.ts`): the workspace's shares; share a tab of its Chrome group; end a share; connect the
   * tab of a share link you pasted to this workspace. */
  z.object({ type: z.literal('browserShares') }),
  z.object({ type: z.literal('browserShareCreate'), groupId: z.string().uuid(), targetId: z.string().min(1).max(256), comment: z.boolean(), expiresInMinutes: RuntimeBrowserShareExpirySchema }),
  z.object({ type: z.literal('browserShareRevoke'), shareId: z.string().uuid() }),
  z.object({ type: z.literal('browserShareConnect'), shareId: z.string().uuid(), secret: z.string().min(16).max(128) }),
  /** Comments (`browser-comments.ts`), as you: the workspace's threads (open ones unless `status` is `all`; one
   * capture's with `captureId`), newest first; a reply in a thread; resolving (or reopening) one; a new thread, from
   * the capture player. */
  z.object({ type: z.literal('browserComments'), status: RuntimeBrowserCommentStatusSchema.optional(), captureId: z.string().uuid().optional(), limit: z.number().int().min(1).max(500).optional() }),
  z.object({ type: z.literal('browserCommentReply'), threadId: z.string().uuid(), text: RuntimeBrowserCommentTextSchema }),
  z.object({ type: z.literal('browserCommentResolve'), threadId: z.string().uuid(), reopen: z.boolean().optional() }),
  z.object({ type: z.literal('browserCommentAdd'), source: RuntimeBrowserCommentSourceSchema, page: RuntimeBrowserCommentPageSchema, anchor: RuntimeBrowserCommentAnchorSchema, text: RuntimeBrowserCommentTextSchema }),
  /** Your Chrome's workspace group from the Browser tab: end its scripts and its single step (Stop); close one of its
   * tabs (also a cloud browser tab); bring one of its tabs to the front in Chrome (Focus in Chrome). */
  z.object({ type: z.literal('browserStop'), groupId: z.string().uuid() }),
  z.object({ type: z.literal('browserCloseTab'), groupId: z.string().uuid(), targetId: z.string().min(1).max(256) }),
  z.object({ type: z.literal('browserFocusTab'), groupId: z.string().uuid(), targetId: z.string().min(1).max(256) }),
  /** Show on page: brings a tab of your Chrome's workspace group to the front with comment mode on and the thread
   * (`threadId`, its root comment's id) open. */
  z.object({ type: z.literal('browserCommentShow'), groupId: z.string().uuid(), targetId: z.string().min(1).max(256), threadId: z.string().uuid() }),
  /** Take over (docs/APERTURE-DESIGN.md §7.2) one tab of the workspace's group on your Chrome or the cloud browser
   * (`groupId` names the browser): you hold it from the device that asked, and none of the agent's commands reach it
   * until Resume agent (`browserResume`) hands it back. */
  z.object({ type: z.literal('browserTakeOver'), groupId: z.string().uuid(), targetId: z.string().min(1).max(256) }),
  z.object({ type: z.literal('browserResume'), groupId: z.string().uuid(), targetId: z.string().min(1).max(256) }),
  /** Everything (`browser-powers.ts`) on the workspace's group on your Chrome `pairingId`: allowed for an hour (`on`),
   * or ended now. */
  z.object({ type: z.literal('browserEverything'), pairingId: z.string().uuid(), on: z.boolean() }),
  /** Adding a tab from your Chrome's popup (`browser-workspaces.ts`): the workspace's group on your Chrome `pairingId`,
   * made or renewed as the agent's `tabs` there does it; the result's `browserGroupId` names it. */
  z.object({ type: z.literal('browserTabGroup'), pairingId: z.string().uuid() }),
  z.object({ type: z.literal('browserArtifact'), machineId: z.string().optional(), artifactId: z.string(), offset: z.number().int().nonnegative(), limit: z.number().int().min(1).max(65536) }),
  z.object({ type: z.enum(simple) }),
  /** `comments`: the staged comments (`stageComment`) the message carries, each with the text they had when it was
   * sent (a page from before that names the id alone: the text it has then); they leave the staged comments once it is in
   * the conversation's inbox. `answers`: the person's staged answers (`stageAnswer`) it carries; the commit that takes it
   * answers each question, and they leave the staged answers. A message with answers may have no text. `requestId`: the
   * caller's key for the input, scoped to the conversation: a prompt sent again with a key the conversation already has
   * adds nothing, and `run` reads what became of it. `attachments`: files given to the agent as a person's attached
   * files (`chat-attachments.ts`); the account resolves them into `<attachment … />` tags before the workspace sees the
   * prompt, so the workspace never receives them. `notes`: the workspace notes the holder included (TEAMS-DESIGN §6),
   * each with the text they send for it; the account checks each is included by them, adds the "Note from <writer>"
   * lines after the text (`notesMessage`) and credits the writers, so the workspace never receives them either. */
  z.object({ type: z.literal('prompt'), text: z.string(), requestId: z.string().min(1).max(512).optional(), draftRevision: z.number().int().nonnegative().optional(), draftText: z.string().optional(), streamingBehavior: z.enum(['steer', 'followUp']).optional(), decisions: z.array(RuntimeMessageDecisionSchema).max(32).optional(), comments: z.array(z.union([CommentIdSchema, CarriedCommentSchema])).max(STAGED_COMMENTS_MAX).optional(), answers: z.array(SentAnswerSchema).max(STAGED_ANSWERS_MAX).optional(), notes: z.array(IncludedNoteSchema).min(1).max(MESSAGE_NOTES_MAX).optional(), attachments: z.array(PromptAttachmentSchema).min(1).max(PROMPT_ATTACHMENTS_MAX).optional().describe('Files for the agent, as if pasted: each a public https url (fetched into drive://workspace/uploads/<date>/) or a driveUrl, with its mediaType and an optional name. They reach the agent as <attachment …/> tags after the text.') }),
  /** What became of the input the conversation took with `requestId` (a `prompt`'s, or `runtime.submit`'s), followed
   * through the turns its questions' answers start (`RuntimeRun`). */
  z.object({ type: z.literal('run'), requestId: z.string().min(1).max(512) }),
  /** Comments (comments.ts): stage one on what the agent wrote, change a staged one's note, or take one back; the
   * lookup's sent comments on some turns and on every revision of the `documents` named (the Goal, the Review Guide,
   * drive docs, repository files: those of the files `drivePaths` and `repoPaths` name when they are given), and the
   * replies to them. */
  /** `by`: its writer's name, which the account sets from who asks, whatever a caller gives. */
  z.object({ type: z.literal('stageComment'), anchor: CommentAnchorSchema, note: CommentNoteSchema, by: z.string().trim().min(1).max(200).optional() }),
  z.object({ type: z.literal('editComment'), id: CommentIdSchema, note: CommentNoteSchema }),
  z.object({ type: z.literal('unstageComment'), id: CommentIdSchema }),
  /** A person's answer to an open question of the conversation, staged for their next message (replacing one staged
   * for it before), or taken back. */
  z.object({ type: z.literal('stageAnswer'), questionId: z.string().min(1).max(512), answer: RuntimeJsonSchema }),
  z.object({ type: z.literal('unstageAnswer'), questionId: z.string().min(1).max(512) }),
  z.object({ type: z.literal('commentLookup'), turnIds: z.array(z.string().min(1)).max(256), documents: z.array(z.enum(OPEN_DOCUMENT_KINDS)).max(OPEN_DOCUMENT_KINDS.length).optional(), drivePaths: z.array(z.string().min(1).max(4096)).max(COMMENT_LOOKUP_FILES).optional(), repoPaths: z.array(z.string().min(1).max(4096)).max(COMMENT_LOOKUP_FILES).optional() }),
  /** `expectedPhase`, when given, is the phase the person last read: a move over a phase that changed since is refused
   * (Undo takes back only its own move). */
  z.object({ type: z.literal('setWorkspacePhase'), phase: z.enum(['plan', 'code', 'review', 'ship']), expectedPhase: z.enum(['plan', 'code', 'review', 'ship']).optional() }),
  z.object({ type: z.literal('cycleRole'), direction: z.enum(['forward', 'backward']) }),
  /** `connection`: the provider picked, of a company that has two. Without it, as releases before the four providers and
   * scripts send it, a company's name means its subscription, then its API. */
  z.object({ type: z.literal('setModel'), provider: z.string(), model: z.string(), connection: z.string().optional() }),
  z.object({ type: z.literal('setThinking'), thinking: z.string().nullable() }),
  z.object({ type: z.literal('setFast'), enabled: z.boolean() }),
  z.object({ type: z.literal('setGoal'), enabled: z.boolean(), objective: z.string().optional() }),
  z.object({ type: z.literal('compact'), instructions: z.string().optional() }),
  z.object({ type: z.literal('removeQueuedMessage'), kind: z.enum(['steering', 'followUp']), index: z.number().int().nonnegative() }),
  z.object({ type: z.literal('promoteQueuedMessage'), index: z.number().int().nonnegative() }),
  /** `answeredBy: 'mcp-client'`: an API client answers through the person's MCP access (MCP Tasks `tasks/update`); the
   * question records that answerer instead of the person. Refused from a person's browser. */
  z.object({ type: z.literal('answerAsk'), id: z.string(), answers: z.array(PendingAskAnswerSchema).readonly(), answeredBy: z.literal('mcp-client').optional() }),
  /** Closes one of the conversation's open questions unanswered; the agent hears that it was dismissed. */
  z.object({ type: z.literal('dismissQuestion'), id: z.string() }),
  z.object({ type: z.literal('navigateTree'), entryId: z.string() }),
  z.object({ type: z.literal('historyPage'), request: SessionHistoryPageRequestSchema }),
  z.object({ type: z.literal('transcriptPage'), request: transcriptPageRequestSchema }),
  z.object({ type: z.literal('transcriptContent'), request: transcriptContentRequestSchema }),
  z.object({ type: z.literal('saveAgentDefinition'), path: z.string(), expectedRevision: z.string().nullable(), content: z.string() }),
]);
export const RuntimeSessionInputSchema = RuntimeIdentitySchema.extend({ conversationId: z.string().optional(), command: RuntimeSessionCommandSchema });
export const RuntimeSessionResultSchema = z.object({ control: SessionControlSchema, browserStatus: RuntimeBrowserStatusSchema.optional(), browserArtifact: RuntimeBrowserArtifactPageSchema.optional(), browserOverview: RuntimeBrowserOverviewSchema.optional(), browserPreview: RuntimeBrowserPreviewSchema.optional(), browserCaptures: z.array(RuntimeBrowserCaptureViewSchema).max(500).optional(), browserCapture: RuntimeBrowserCaptureViewSchema.optional(),
  browserShares: z.array(RuntimeBrowserShareSchema).max(100).optional(), browserShare: RuntimeBrowserShareSchema.optional(), browserConnectedTab: RuntimeBrowserConnectedTabSchema.optional(),
  browserComments: z.array(RuntimeBrowserCommentThreadViewSchema).max(500).optional(), browserComment: RuntimeBrowserCommentThreadSchema.optional(),
  browserCaptureShares: z.array(RuntimeBrowserCaptureShareSchema).max(100).optional(), browserCaptureShare: RuntimeBrowserCaptureShareSchema.optional(), browserGroupId: z.string().uuid().optional(),
  setup: AgentSetupSchema.optional(), historyPage: SessionHistoryPageSchema.optional(), transcriptPage: transcriptPageSchema.optional(), transcriptContent: transcriptContentPageSchema.optional(), usage: SessionUsageReportSchema.optional(), commentLookup: CommentLookupSchema.optional(), run: RuntimeRunSchema.optional() });
export type RuntimeSessionCommand = z.infer<typeof RuntimeSessionCommandSchema>;
export type RuntimeSessionInput = z.infer<typeof RuntimeSessionInputSchema>;
export type RuntimeSessionResult = z.infer<typeof RuntimeSessionResultSchema>;
export type AgentSetupView = z.infer<typeof AgentSetupSchema>;
export type SaveAgentDefinitionInput = Omit<Extract<RuntimeSessionCommand, { type: 'saveAgentDefinition' }>, 'type'>;
export type WorkspacePhase = 'plan' | 'code' | 'review' | 'ship';
export type RuntimeEvent = { type: string; [key: string]: unknown };
export const TranscriptEventSchema = z.object({ ordinal: z.number().int().nonnegative(), kind: z.string(), payload: z.record(z.string(), z.unknown()), createdAt: z.string() });
export const RuntimeTranscriptSchema = z.array(TranscriptEventSchema.extend({ sessionId: z.string() }));
export type TranscriptEvent = z.infer<typeof TranscriptEventSchema>;
export interface RuntimeSession {
  id: string; sessionFile: string;
  isAvailable(): boolean;
  prompt(text: string, options?: { streamingBehavior?: 'steer' | 'followUp' }): Promise<boolean>;
  subscribe(handler: (event: RuntimeEvent) => void): () => void;
  subscribeActivity(handler: (activity: SessionActivity, failure: AgentFailure | null) => void): () => void;
  activity(): { activity: SessionActivity; failure: AgentFailure | null };
  persist(): Promise<void>; handoff(): Promise<boolean>; reloadSettings(): Promise<void>; instructionsChanged(): Promise<void>; inferenceChanged(): Promise<void>;
  setWorkspacePhase(phase: WorkspacePhase): Promise<void>; resume(): Promise<void>; dispose(): Promise<void>;
  control(): Promise<SessionControlView>; agentSetup(): Promise<AgentSetupView>; saveAgentDefinition(input: SaveAgentDefinitionInput): Promise<AgentSetupView>; historyAnchorId(): Promise<string | null>;
  cycleRole(direction: 'forward' | 'backward'): Promise<SessionControlView>; setModel(provider: string, model: string): Promise<SessionControlView>; setThinking(thinking: string | null): Promise<SessionControlView>; setFast(enabled: boolean): Promise<SessionControlView>; setGoal(input: { enabled: boolean; objective?: string }): Promise<SessionControlView>; compact(instructions?: string): Promise<SessionControlView>; clearQueue(): Promise<SessionControlView>; removeQueuedMessage(kind: 'steering' | 'followUp', index: number): Promise<SessionControlView>; promoteQueuedMessage(index: number): Promise<SessionControlView>; answerAsk(id: string, answers: readonly PendingAskAnswer[]): Promise<SessionControlView>; stop(): Promise<SessionControlView>; navigateTree(entryId: string): Promise<SessionControlView>; messages(): Promise<unknown[]>;
}
export type RuntimeOpenInput = { projectId: string; workspaceId: string | null; workingDirectory: string; sessionKey: string; artifactsDir: string; executionFailure?: AgentFailure | null };
export interface AgentRuntime { create(input: RuntimeOpenInput, signal?: AbortSignal): Promise<RuntimeSession>; open(input: RuntimeOpenInput & { sessionFile: string }, signal?: AbortSignal): Promise<RuntimeSession>; transcript(sessionFile: string): Promise<TranscriptEvent[]>; checkpointTranscript(bytes: Uint8Array): Promise<TranscriptEvent[]>; checkpointReference(sessionFile: string): Promise<{ conversationId: string; cursor: number }>; }
