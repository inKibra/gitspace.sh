import { providerErrorText, WORKSPACE_REPORT_ENTRY, type AskAnswerSource, type WorkspaceTurnReport } from '@gitspace/blocks';
import { createWithdrawnNotices } from './withdrawn-notices.js';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import type { Conversation, ConversationId, ConversationRecord, Cursor, EntryRecord, Harness, TaskId, TaskRecord, EntryId, CommitPublication, SubmissionRecord, RunFailure, RunFailureReason } from '@earendil-works/pi-durable';
import { AssistantEntry, GenerationTask, LiveDoc, ToolResultEntry, UserEntry } from '@earendil-works/pi-durable';
import { appendNotice, CacheNoticesDoc } from './notices.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { diffRevisions, type Op } from '@earendil-works/chord/delta';
import { createRuntimeHarness, createConversationTools, AgentDefinitionContextDoc, BlockAsksDoc, BlockCorrectionsDoc, BlockFixEntry, CommentLookupDoc, MediaPinsDoc, StagedCommentsDoc, SubagentRunQueueDoc, commentWindow, correctedReply, type SubagentMetadata, ProcessExitsDoc, QuestionsDoc, WorkspaceDoc, answerMcpElicitation, answerPlan, closeRepliedQuestions, expireMcpElicitations, expireSecureInputs, mcpElicitationResult, questionRefusal, recordMachineReconnection, recordProcessExit, replyQuestion, secureInputOpen, settleSecureInput, exportCloneContext, buildSelectedContext, importWorkspaceContext, type DriveTextReader, type ExportedWorkspaceContext, type PlanDecision, type QuestionClosure, type ToolServices, type RuntimeHarnessOptions } from '@gitspace/runtime-core';
import { RuntimeApprovalAnswerSchema, RuntimeJsonSchema, RuntimeLifecycleApprovalAnswerSchema, RuntimeSnapshotSchema, RuntimeWatchEventSchema, RuntimeToolResultSchema, WORKSPACE_TOOL_RESULTS_MAX_BYTES, attachmentOutOfStep, questionState, receiptDigest, scriptQuestionId, type RuntimeMcpElicitationForm, type RuntimeToolResult, type RuntimeSiteQuestion, type RuntimeSnapshot, type RuntimeWatchEvent, type RuntimeSubmitInput, type RuntimeCancelInput, type RuntimeAnswerInput, type RuntimeGitCheckpoint, type RuntimeTurnStarter, type RuntimeWorkspaceStatus, type WorkspaceContextHandoff } from '@gitspace/protocol-runtime';
import type { CommentsDocument } from '@gitspace/protocol-runtime/comments';
import { DurableObjectSqliteDatabase } from './sqlite.js';
import { AttachmentStore, isAttachmentOnline, isAttachmentReady, type AttachmentServices } from './attachments.js';
import { applyInferenceThinking, createSessionControls, SessionControlsDoc, type SessionControlServices } from '@gitspace/runtime-core/session-controls';
import type { PendingAskAnswer, RuntimeSessionCommand, RuntimeSessionResult } from '@gitspace/protocol-runtime/session-controls';
import { filesLeftOnMachines, filesLeftText, RuntimeSnapshotCommitInputSchema, type RuntimeBrowsersDocument, type RuntimeProcessExitedInput, type RuntimeSecureInputAnswer, type RuntimeSnapshotCommitInput, type RuntimeSnapshotCommitResult } from '@gitspace/protocol-runtime';
import { ADDENDUM, commandsLeftRunning, createAutomationRequests, PlanDoc, TodosDoc, UNANSWERED_INPUT, type RuntimeAutomationInput, type RuntimeRequestStatus } from '@gitspace/runtime-core';
import type { JsonValue } from '@earendil-works/chord/json';
import { createSessionHistory } from './session-history.js';
import { boundSnapshotMessages, createReplicaStore, replicaEvents } from './replica-store.js';
import { WorkspaceDraftStore } from './draft.js';
import type { WorkspaceDraftSave, WorkspaceDraftSaveResult } from '@gitspace/protocol-runtime/draft';
import { CloudFileStore } from './cloud-files.js';
import { createConflictNotices } from './conflicts.js';
import { CodeSearchIndex, type CodeSearchSource } from './cloud-search-index.js';
import { HistorySearchIndex } from './history-search-index.js';
import { artifactsWorkspaceRepository, type ArtifactsCodeStore } from './artifacts.js';
import { cutForAgent, type GitLfsConfirmedObject, type GitLfsObject, type GitLfsStore, type TextSource, type WaitingAutomation, type WaitingScript, type WorkspaceReport, type WorkspaceRuns, type WorkspaceStatusSummary } from '@gitspace/protocol-workspace';
import type { HistorySearchRequest, HistoryWorkspaceHits, RuntimeTranscriptRange } from '@gitspace/runtime-core/history';
import type { WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { readAgentDefinitionFiles, type AgentDefinitionFile } from './agent-definition-files.js';
import { transcriptResponse, type MessageAuthorsReader, type RuntimeTranscriptFormat, type TranscriptImageUrl } from './transcript.js';
import { createRunningMarks, megabytes, messageCharacters, type RunningMarks, type RunningStep } from './running-marks.js';
import { SaveTimes, type SaveSpeed, type SaveSteps } from './save-times.js';
import { createRequestLoad, estimateMemory } from './memory-estimate.js';
import { createStorageReads, type StorageReads } from './storage-reads.js';
import { measureEntries, measureTables, openWakeRecord, type WakeRecord } from './wake-record.js';
import { linkImportedDrives, stubCodemodeChildren } from './entry-migrations.js';
import { isolateRuntimes, openIsolateRuntime, type IsolateRuntime } from './isolate-runtimes.js';
import { createStoredRetry } from './stored-retry.js';
import { agentActivity, agentCounts, conversationStatus, standingFailure, workspacePlanStep, workspaceRuns, workspaceStatusSummary, workspaceTodo, workspaceWaiting } from './workspace-status.js';
import { createToolResultStore, type WorkspaceToolResults } from './tool-results.js';
import { createMessageDecisions, type SentDecisions } from './message-decisions.js';
export type { SentDecisions } from './message-decisions.js';
export type WorkspaceRuntimeOptions = Omit<RuntimeHarnessOptions, 'storage' | 'unfinished' | 'tools' | 'contextRead'> & { /** The runtime keeps long tool output in its own storage. */ tools: Omit<RuntimeHarnessOptions['tools'], 'results'>; lfs: GitLfsStore; /** `uncommitted`: the large files of the workspace's current versions that no commit holds. */ retainLfs(checkpoint: RuntimeSnapshotCommitInput['checkpoint'], publicationId: string | undefined, uncommitted: GitLfsObject[]): Promise<void>; code: Pick<ArtifactsCodeStore, 'readFile' | 'writeSnapshot' | 'mergeSnapshot' | 'listSnapshotPaths' | 'changedSnapshotPaths'> & Partial<Pick<ArtifactsCodeStore, 'readCommit'>> & CodeSearchSource; initialCheckpoint?: (repo: WorkspaceRepository) => Promise<RuntimeSnapshotCommitInput['checkpoint'] | null>; /** Markdown for a document file (PDF, Office), or null for any other file. */ documentMarkdown?: (name: string, bytes: Uint8Array<ArrayBuffer>) => Promise<string | null>; /** Reads a `drive://` artifact as UTF-8 text (or null when non-text/missing), for declarative context selection. */ readDrive?: DriveTextReader; /** The workspace's repositories, read at each use; without it the workspace is its one repository at `.`. */ repositories?: () => readonly WorkspaceRepository[]; browser?: RuntimeBrowserService; storage: DurableObjectStorage; identity: Pick<RuntimeSnapshot, 'projectId' | 'workspaceId'>; attachments: AttachmentServices; session: Pick<SessionControlServices, 'catalog' | 'reload' | 'payer'>; /** The workspace's Chrome groups, read from stored rows for `gitspace.browsers` (docs/APERTURE-DESIGN.md §4.2). */ browsers?: () => Promise<RuntimeBrowsersDocument>; waitUntil(promise: Promise<unknown>): void; schedule(timestamp: number): Promise<void>; /** True while the host still owes a status delivery to the account index, so rebuilds with no snapshot diff still flush it. */ statusOwed?(): boolean; /** Called synchronously with each changed snapshot and its status summary right after the storage write that publishes it; `reply`: the main conversation's latest assistant text, whole (the report holds its first 280 characters), null before one. */ published?(snapshot: RuntimeSnapshot, report: WorkspaceReport, reply: string | null): void ; /** The automation whose message an input with this request id is, null for any other. */ automationOf?(requestId: string): WaitingAutomation | null; /** The scripts a machine's setup step, by its run id, waits to have approved, and since when; null when it waits for none. */ setupApproval?(runId: string): { since: string; scripts: readonly WaitingScript[] } | null; /** When a machine's setup step, by its run id, ended; null when it hasn't, or nobody knows. */ setupEnded?(runId: string): string | null; /** Whether a phase of a setup ever succeeded in the workspace, on any machine. */ setUpBefore?(phase: string): boolean; /** The canonical snapshot changed; these attached machines do not hold it yet. */ snapshotChanged?(machineIds: string[]): void; /** How long the newest saves took: when they turn slow or quick again, and now and then between. */ savesTold?(speed: SaveSpeed): void; /** The host's own work for this workspace under way now, by name. */ background?(): string[]; /** A main-conversation input submitted with a request id started its turn (called at once, before the publication that shows it) or that turn ended (called once its reply is read). */ turnChanged?(requestId: string, turn: RuntimeTurn): void; /** A person's prompt (a call carrying their device) is about to enter a conversation. */ personPrompted?(): void; /** A person (`deviceId`) approved or rejected a conversation's proposed plan; called once the answer is stored. */ recordDecision?(decision: PlanDecision & { deviceId: string }): Promise<void>; /** The decisions a person's prompt carried, once the prompt is placed in its conversation; called again (on the next submission change or wake) until it resolves, so it must accept the same message twice. */ recordMessageDecisions?(sent: SentDecisions): Promise<void>; /** A browser-loadable URL for a stored image a transcript row names. */ imageUrl?: TranscriptImageUrl; /** Who wrote the messages a transcript shows. */ messageAuthors?: MessageAuthorsReader; /** What the host keeps in memory for this runtime, by holder name, for the memory estimate line. */ memoryHolders?(): Promise<Record<string, unknown>>; /** The release this code is, recorded at each open so the next one can tell a code update from a restart. */ version?: string };
/** The main conversation's turn for an input submitted with a request id; `withdrawn`: the input was taken back before
 * it ran (a person's cancel); `asked`: its reply ends asking the person (a required block ask), and `text` is the
 * question. */
export type RuntimeTurn = { state: 'queued' } | { state: 'running' } | { state: 'ended'; outcome: 'finished' | 'asked' | 'failed' | 'withdrawn'; text: string | null; source: TextSource | null };
/** One message of a turn, its text cut short. */
export type RuntimeTurnItem = { role: 'user' | 'assistant' | 'tool'; text: string };
/** `historyFrom`: for a submission, the history ordinal from which its input and everything after it are read. */
export type RuntimeAccepted = { accepted: true; cursor: number; conversationId?: string; historyFrom?: number };
/** An open question as the project agent sees it. `kind` tells a plan approval (`propose_plan`) from a tool action's
 * approval; `why` says why a person decides it, null for a question the project agent may answer: a plain ask, or an
 * MCP server's form that does not look like it asks for a secret (`form`: its fields; answered with them as one JSON
 * object written as the answer, or Decline or Cancel). */
export type ProjectQuestion = { id: string; conversation: string; kind: ProjectQuestionKind; prompt: string; choices: string[]; answerable: boolean; why: string | null; form?: RuntimeMcpElicitationForm };
/** What became of one answer the project agent delivered: the question took it, or it was no longer open (`reason`). */
export type ProjectAnswerOutcome = { delivered: true } | { delivered: false; reason: string };
type ProjectQuestionKind = 'ask' | 'plan-approval' | 'tool-approval' | 'lifecycle-approval' | 'takeover' | 'secure-input' | 'mcp-elicitation' | 'script-approval';
const PERSON_DECIDES: Record<Exclude<ProjectQuestionKind, 'ask'>, string> = {
  'plan-approval': 'A person approves this: approving or rejecting a plan is their decision.',
  'tool-approval': 'A person approves this: the agent asked a person to allow a tool action.',
  'lifecycle-approval': 'A person approves this: lifecycle scripts run only once a person allows them.',
  takeover: 'A person answers this: it asks them to take over a browser tab.',
  'secure-input': 'A person answers this: it asks for a secret only a person types, on GitSpace\'s secure-input page.',
  'mcp-elicitation': 'A person answers this: the MCP server sends them to a page, or its form looks like it asks for a secret.',
  'script-approval': 'A person approves this: a script runs by name only once someone its scope lets approve it has, with their passkey.',
};
function projectQuestionKind(question: { kind: 'ask' | 'approval' | 'takeover' | 'lifecycle-approval' | 'secure-input' | 'mcp-elicitation' | 'script-approval'; tool?: unknown }): ProjectQuestionKind {
  if (question.kind === 'approval') return question.tool === undefined ? 'plan-approval' : 'tool-approval';
  return question.kind;
}
/** Waking a paused cache before its environment run is dispatched can take minutes; discovery cannot. A sync capture
 * uploads the machine's changes. */
const MANAGEMENT_TIMEOUT_MS: Readonly<Record<'mcp_discover' | 'lifecycle' | 'sync' | 'script', number>> = { mcp_discover: 30_000, lifecycle: 240_000, sync: 120_000, script: 600_000 };
type ManagementTool = keyof typeof MANAGEMENT_TIMEOUT_MS;
type RuntimeBrowserService = NonNullable<SessionControlServices['browser']>;
export type WorkspaceRuntime = {
  harness: Harness;
  attachments: AttachmentStore;
  cloudFiles: CloudFileStore;
  /** How long the workspace's last saves took, step by step. */
  saves: SaveTimes;
  /** Indexed search of the canonical snapshot; needs no machine. */
  codeSearch: CodeSearchIndex;
  /** Tool outputs longer than the transcript keeps, read as `result://` paths. */
  toolResults: WorkspaceToolResults;
  snapshot(): Promise<RuntimeSnapshot>;
  /** `tools` is a subagent's own tool list; null for the main conversation. */
  browserConversation(conversationId: string): Promise<{ id: ConversationId; root: boolean; tools: readonly string[] | null }>;
  submit(input: RuntimeSubmitInput, deviceId?: string): Promise<RuntimeAccepted>;
  saveDraft(input: WorkspaceDraftSave, deviceId: string): Promise<WorkspaceDraftSaveResult>;
  cancel(input: RuntimeCancelInput): Promise<RuntimeAccepted>;
  /** An answer to an open question by `actor.starter` (null: a machine, which is nobody); the asking conversation hears it
   * as its next input, in a turn of its own (`text`, when given, is what it hears instead of the answer's own
   * description). Somebody's answer also closes the conversation's other open questions as replied. A question that is
   * not open refuses it, except a retry of the answer it already has. */
  answer(input: RuntimeAnswerInput, actor: { deviceId: string; canApprove: boolean; starter: RuntimeTurnStarter | null }, text?: string): Promise<RuntimeAccepted>;
  /** Runtime events newer than `after`, bounded: a snapshot for null, nothing when current, otherwise the retained
   * deltas after it, or a reset when it is ahead, expired or further behind than one read returns. */
  events(after: number | null): Promise<RuntimeWatchEvent[]>;
  wake(): Promise<void>;
  /** `deviceId` and `by`: the device and principal of the person who sent the command, when a person sent it; `starter`:
   * who gives an answer in it, nobody without one. */
  session(conversationId: string | undefined, command: RuntimeSessionCommand, canApprove?: boolean, deviceId?: string, by?: string, starter?: RuntimeTurnStarter | null): Promise<RuntimeSessionResult>;
  /** Whether a person's message to the conversation (the main one without an id) replies to a question it has open. */
  asks(conversationId: string | undefined): Promise<boolean>;
  /** The one status summary of this workspace. */
  status(): Promise<RuntimeWorkspaceStatus>;
  /** `labelOf`: a machine's name as people know it. */
  cacheReady(attachmentId: string, generation: number, labelOf: (machineId: string) => Promise<string>): Promise<void>;
  /** A machine's report that one of the workspace's processes exited; its watch delivers the notice. */
  processExited(daemon: RuntimeProcessExitedInput['daemon']): Promise<void>;
  /** A machine of this workspace reconnected: each process watch checks its machine again, as a machine that restarted
   * lost the exit waits it held. */
  machineReconnected(): Promise<void>;
  /** A cloud write's publication outcome is unknown: a later wake finishes it, on a backoff that new uncertainty starts
   * over once retrying stopped. */
  publicationUncertain(error: unknown): Promise<void>;
  /** An agent asked for this attachment: once the machine reports it ready, the conversation is told so it can retry. */
  noticeWhenReady(input: { attachmentId: string; generation: number; conversationId: string; label: string }): void;
  /** A line in the main conversation about the workspace's machines, read by the agent on its next turn; it does not
   * start one. A `key` posts it at most once. */
  /** A line in the main conversation that does not start a turn; `source` labels it (default Machine). */
  notice(text: string, key?: string, source?: string): Promise<void>;
  /** A line in the main conversation in the words of `author`, nobody of this workspace: once per `requestId`, it starts no
   * turn, and waits for the running one to end while its person has secrets unlocked (`OthersWords`). */
  othersNotice(notice: { requestId: string; text: string; source: string; author: string }): Promise<void>;
  /** The main-conversation turn of the input submitted with `requestId`; null when there is none. */
  turn(requestId: string): Promise<RuntimeTurn | null>;
  /** The newest `limit` messages of that turn, oldest first, each cut short. */
  turnItems(requestId: string, limit: number): Promise<RuntimeTurnItem[]>;
  /** The main conversation and the turns of its comment window, oldest first (`commentWindow`): where comments and
   * workspace notes go. */
  commentTurns(): Promise<{ conversationId: string; turns: string[] }>;
  /** A workspace's report of a turn this workspace (the project agent, or a stack's head) started there. Quiet, a line
   * the agent reads on its next turn; wake, an event that starts one (after the current one when it is busy). */
  workspaceReport(report: WorkspaceTurnReport, onDone: 'quiet' | 'wake'): Promise<void>;
  /** The questions open in this workspace, main and subagents, as the project agent or its stack's head reads them. */
  projectQuestions(): Promise<ProjectQuestion[]>;
  /** The project agent or this workspace's stack head (`by`) answers a plain ask in the person's place, with that
   * person's approval (`for`, their name; `starter`, who they are): the question records both, and the
   * asking conversation's next input says who answered. A question no longer open is not delivered (a retry of this same
   * answer is); approvals, take-over requests and answers that do not fit are refused. */
  projectAnswer(input: { questionId: string; answers: readonly PendingAskAnswer[]; for: string; by: AskAnswerSource; starter: RuntimeTurnStarter }): Promise<ProjectAnswerOutcome>;
  /** Version `n` of approved script `scriptId`, which a conversation here submitted, was decided (`outcome`) by `starter`
   * (null when nobody decided it, such as one replaced elsewhere): its open question closes and that conversation hears
   * `text` as its next input, starting a turn when it is idle. A version with no open question here changes
   * nothing. */
  scriptDecided(input: { scriptId: string; n: number; outcome: string; text: string; starter: RuntimeTurnStarter | null }): Promise<void>;
  /** What a conversation here proposed (an automation, this workspace's Space API) was decided on its own page by
   * `starter`: its open card, whose id begins with `card`, closes as answered, and that conversation hears `text` as its
   * next input, starting a turn when it is idle. Without an open card nothing changes. */
  proposalDecided(input: { card: string; approved: boolean; text: string; starter: RuntimeTurnStarter }): Promise<void>;
  /** The site question `questionId` asks for (`ask_site`), null once it is closed. */
  siteQuestion(questionId: string): Promise<RuntimeSiteQuestion | null>;
  /** `starter` answered it on its card, or decided the site it waited for: it closes with `choice` and its conversation
   * hears `text` as its next input. One that is closed already stays as it is. */
  siteAnswered(input: { questionId: string; choice: string; text: string; starter: RuntimeTurnStarter }): Promise<void>;
  /** You took a tab the agent was using, or handed one back (docs/APERTURE-DESIGN.md §7.2), or asked for a capture's
   * steps to be replayed (§11); a person commented on a page or replied in a comment thread (§9): an event for the
   * main conversation, which starts a turn when it is idle (after the current one when it is busy). `starter`: who handed
   * a tab back (null: its hold ended by itself), which answers the take-over card that asked for it. `words`: whose words
   * a comment or a replay holds (`ConversationEventSchema`). */
  browserEvent(event: { kind: 'browser-taken' | 'browser-handback' | 'capture-replay' | 'page-comment'; requestId: string; sender: { id: string; name: string }; text: string; payload: JsonValue; starter?: RuntimeTurnStarter | null; words?: { author: string; how: string }[] }): Promise<void>;
  /** Secure input (docs/APERTURE-DESIGN.md §10.1): `secureInputOpen` says whether question `questionId` still waits
   * for request `requestId` (a page fills a value only while it does); `secureInputSettled` answers it with what the
   * fill did, given by `starter`, which its conversation hears as its next input. */
  secureInputOpen(questionId: string, requestId: string): Promise<boolean>;
  secureInputSettled(questionId: string, requestId: string, answer: RuntimeSecureInputAnswer, starter: RuntimeTurnStarter | null): Promise<void>;
  invokeConversationTool: ToolServices['invoke'];
  /** A human request run once per request id as a tool call of the main conversation: MCP discovery, a sync action,
   * an environment run dispatched to the cache machine its arguments name, or an approved script's button in an app. */
  manage(input: { tool: ManagementTool; requestId: string; args: JsonValue }): Promise<RuntimeToolResult>;
  /** `save` times the commit's steps. */
  snapshotCommit(input: RuntimeSnapshotCommitInput, save?: SaveSteps): Promise<RuntimeSnapshotCommitResult>;
  lfsRoots(): RuntimeSnapshotCommitInput['checkpoint'][];
  reconcileLfsSources(objects: readonly GitLfsConfirmedObject[]): Promise<void>;
  /** An automation run's instruction to the main conversation, submitted once per request id; its turn reports through `turnChanged`. */
  automationSubmit(input: RuntimeAutomationInput): Promise<{ conversationId: string }>;
  /** The run's batch grew while its instruction waits in the inbox (behind the running turn, or for its next tool
   * boundary when steered): the instruction takes the new text, still one input. False once it was placed or withdrawn. */
  automationUpdate(input: { requestId: string; text: string }): Promise<boolean>;
  /** A person's cancel: withdraws the instruction, or stops the workspace agent once it has started. */
  automationCancel(requestId: string): Promise<RuntimeRequestStatus>;
  transcript(conversationId?: string, format?: RuntimeTranscriptFormat, range?: RuntimeTranscriptRange): Promise<Response>;
  /** `history_search` in this workspace: ranked hits from its transcript index, and a bounded scan of what it does not
   * cover yet (`HistorySearchIndex`). */
  historySearch(request: HistorySearchRequest): Promise<HistoryWorkspaceHits>;
  /** Exports the main conversation's context (`clone` for a cache-warm post-compaction prefix, or `select` for picked entries/turns/drive docs) to seed a child workspace. */
  exportContext(input: { sourceWorkspaceName: string; handoff: Exclude<WorkspaceContextHandoff, { mode: 'none' }> }): Promise<ExportedWorkspaceContext>;
  /** Idempotently imports an exported `clone` or `select` context into a freshly created workspace's main conversation. */
  importContext(payload: ExportedWorkspaceContext): Promise<{ imported: boolean; entriesWritten: number }>;
  /** Rebuilds the snapshot and publishes what changed. `report`: the workspace's report (`published`) changed though its
   * snapshot may not have, as when a setup step that waits gets to know which scripts it waits for. */
  publish(report?: 'report'): void;
};
type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type InputSubmission = Extract<SubmissionRecord, { type: 'input' }>;
type ModelMessage = NonNullable<EntryRecord['model']>[number];
/** A turn report's reply, failure or question. */
const REPORT_CHARACTERS = 280;
/** Each message `turnItems` returns. */
const TURN_ITEM_CHARACTERS = 400;
const REPORT_VERB: Record<WorkspaceTurnReport['outcome'], string> = { finished: 'finished', failed: 'failed', asked: 'asked', approval: 'needs approval' };
/** Why the newest run ended without an answer, as the chat says it, from pi's `runFailure`; null for an ending the person
 * caused (Stop, a reset) or that needs no notice (nothing to answer). `detail` is pi's: a provider error, the missing
 * model, what was cut off and how often, or the tool rounds taken. */
const RUN_FAILURE: Record<RunFailureReason, ((detail: string | undefined) => string) | null> = {
  model_error: detail => providerErrorText(detail ?? 'The model request failed'),
  no_model: detail => `No model was available${detail ? ` (${detail})` : ''}.`,
  faulted: detail => `The run stopped on an internal error${detail ? `: ${detail}` : ''}. Continue runs it again.`,
  orphaned: detail => `The run could not continue after an update${detail ? ` (${detail})` : ''}. Continue runs it again.`,
  interrupted: detail => `The run stopped because the workspace kept restarting while the model answered${detail ? ` (${detail})` : ''}. Continue runs it again.`,
  restart_limit: detail => `The run stopped after being cut off too often${detail ? ` (${detail})` : ''}. Continue runs it again.`,
  turn_limit: detail => `The run reached its limit of tool rounds${detail ? ` (${detail})` : ''}. Continue picks it up from there.`,
  aborted: null, reset: null, nothing_to_answer: null,
};
function textParts(content: ModelMessage['content']): string {
  if (typeof content === 'string') return content;
  const texts: string[] = [];
  for (const part of content) if (part.type === 'text') texts.push(part.text);
  return texts.join('\n');
}
/** A message of a turn as `turnItems` shows it; none for the system prompt a model request recorded. */
function turnItem(message: ModelMessage): RuntimeTurnItem[] {
  const cut = (text: string) => text.length <= TURN_ITEM_CHARACTERS ? text : `${text.slice(0, TURN_ITEM_CHARACTERS)}…`;
  if (message.role === 'toolResult') return [{ role: 'tool', text: cut(`${message.toolName}: ${textParts(message.content)}`) }];
  if (message.role === 'user') return [{ role: 'user', text: cut(textParts(message.content)) }];
  if (message.role !== 'assistant') return [];
  const parts: string[] = [];
  for (const part of message.content) {
    if (part.type === 'text') parts.push(part.text);
    else if (part.type === 'toolCall') parts.push(`[${part.name} ${JSON.stringify(part.arguments)}]`);
  }
  return [{ role: 'assistant', text: cut(parts.join('\n')) }];
}
/**
 * How long work in progress (a model request, a merge, a machine command) may go without an event to the object. Pending
 * fetches, RPCs and timers keep a Durable Object in memory for up to 15 minutes each; this alarm covers longer ones,
 * and is set only while such work runs, so an idle workspace holds no alarm and is not billed.
 */
const HEARTBEAT_MS = 30_000;
/** The least time between two turn-end memory estimates of one object; a burst of turn ends runs one. */
const MEMORY_ESTIMATE_INTERVAL_MS = 30_000;
/** How long an open may spend measuring the database's tables; the tables left over are named only. */
const TABLES_BUDGET_MS = 2_000;
export async function createWorkspaceRuntime(options: WorkspaceRuntimeOptions): Promise<WorkspaceRuntime> {
  const heartbeat = () => { options.schedule(Date.now() + HEARTBEAT_MS).catch((error: unknown) => options.onReport(error, 'alarm')); };
  const marks = createRunningMarks(options.storage.sql, heartbeat);
  if (marks.leftover.length) console.error(JSON.stringify({ event: 'runtime_reset_during', workspaceId: options.identity.workspaceId, running: marks.leftover }));
  const wake = openWakeRecord(options.storage.sql, options.version ?? null, marks.leftover.map(mark => mark.step));
  // Counted open from here until its session closes, so the lines of this open include it.
  const resident = openIsolateRuntime(options.identity.workspaceId);
  // Before pi opens, so its first read of a conversation's range finds the migrated entries.
  try {
    const migrated = stubCodemodeChildren(options.storage.sql);
    if (migrated) console.info(JSON.stringify({ event: 'codemode_children_stubbed', workspaceId: options.identity.workspaceId, ...migrated }));
  } catch (error) { console.error(JSON.stringify({ event: 'codemode_children_stub_failed', workspaceId: options.identity.workspaceId, error: error instanceof Error ? error.message : String(error) })); }
  try {
    const linked = linkImportedDrives(options.storage.sql);
    if (linked) console.info(JSON.stringify({ event: 'imported_drives_linked', workspaceId: options.identity.workspaceId, ...linked }));
  } catch (error) { console.error(JSON.stringify({ event: 'imported_drives_link_failed', workspaceId: options.identity.workspaceId, error: error instanceof Error ? error.message : String(error) })); }
  // Before the open, so an open that exhausts the object's memory still leaves the line.
  if (wake.tablesDue()) {
    try { console.info(JSON.stringify({ event: 'workspace_database_tables', workspaceId: options.identity.workspaceId, projectId: options.identity.projectId, databaseBytes: options.storage.sql.databaseSize, ...measureTables(options.storage.sql, TABLES_BUDGET_MS), ...isolateRuntimes() })); }
    catch (error) { console.error(JSON.stringify({ event: 'workspace_database_tables_failed', workspaceId: options.identity.workspaceId, error: error instanceof Error ? error.message : String(error) })); }
  }
  if (wake.entriesDue()) {
    try { console.info(JSON.stringify({ event: 'workspace_entry_sizes', workspaceId: options.identity.workspaceId, projectId: options.identity.projectId, ...measureEntries(options.storage.sql) })); }
    catch (error) { console.error(JSON.stringify({ event: 'workspace_entry_sizes_failed', workspaceId: options.identity.workspaceId, error: error instanceof Error ? error.message : String(error) })); }
  }
  // Opening reads every conversation's newest entries, screenshots included: its mark names the stage it reached.
  const opening = marks.stage('runtime open', `opening storage; database ${megabytes(options.storage.sql.databaseSize)}`);
  try {
    const runtime = await openWorkspaceRuntime(options, marks, heartbeat, opening, wake, createStorageReads(), resident);
    void runtime.harness.closed.then(() => { resident.close(); });
    return runtime;
  } catch (error) {
    resident.close();
    throw error;
  } finally { opening.end(); }
}
async function openWorkspaceRuntime(options: WorkspaceRuntimeOptions, marks: RunningMarks, heartbeat: () => void, opening: RunningStep, wake: WakeRecord, reads: StorageReads, resident: IsolateRuntime): Promise<WorkspaceRuntime> {
  // Each transaction indexes the transcript entries it wrote, inside it (`HistorySearchIndex.written`).
  let indexWrites = () => {};
  const storage = await SqliteStorage.open(new DurableObjectSqliteDatabase(options.storage, reads, () => indexWrites()));
  /** A reporter of failures from one source (`RuntimeHarnessOptions.onReport`). */
  const reporting = (source: string) => (error: unknown) => options.onReport(error, source);
  const withdrawn = createWithdrawnNotices(options.storage.sql);
  // Before the harness opens, so every entry it writes is indexed; the backfill of older entries runs from alarms.
  const historySearch = new HistorySearchIndex({ storage: options.storage, withdrawn, schedule: options.schedule, report: reporting('history search'), mark: marks.stage });
  indexWrites = () => historySearch.written();
  options.waitUntil(historySearch.scheduleBackfill().catch(reporting('history search')));
  opening.update('opening the harness');
  const toolResults = createToolResultStore(options.storage.sql, options.identity.workspaceId, WORKSPACE_TOOL_RESULTS_MAX_BYTES);
  // pi keeps the context of each conversation with live work in memory, out of reach: its size is taken from the
  // messages its newest model request was built from.
  const contextCharacters = new Map<string, number>();
  const requestLoad = createRequestLoad();
  // A sleeping task (a backoff, a scheduled start) is woken by the runtime alarm; pi keeps no timer that holds the object.
  const runtime = await createRuntimeHarness({ ...options, tools: { ...options.tools, results: toolResults }, storage, models: marks.models(options.models, requestLoad.begin), unfinished: marks.unfinished, onWake(wake) { if (wake.at !== undefined) options.schedule(wake.at).catch(reporting('alarm')); }, contextRead(conversationId, messages) {
    const sizes = messageCharacters(messages);
    contextCharacters.set(conversationId, sizes.characters + sizes.imageCharacters);
  } });
  const { harness } = runtime;
  const attachments = new AttachmentStore(options.storage, { ...options.attachments, dispatch: input => { heartbeat(); return options.attachments.dispatch(input); } });
  // Sync merges and cloud writes build snapshots in memory: each is marked while it runs.
  const code: Pick<WorkspaceRuntimeOptions['code'], 'readFile' | 'writeSnapshot' | 'mergeSnapshot' | 'listSnapshotPaths' | 'changedSnapshotPaths' | 'readCommit'> = {
    readFile: (...args) => options.code.readFile(...args),
    ...(options.code.readCommit ? { readCommit: (...args: Parameters<ArtifactsCodeStore['readCommit']>) => options.code.readCommit!(...args) } : {}),
    writeSnapshot: input => marks.run('cloud write', `${input.mutations.length} files, ${input.mutations.reduce((sum, mutation) => sum + (mutation.content?.byteLength ?? 0), 0)} bytes`, () => options.code.writeSnapshot(input)),
    mergeSnapshot: input => {
      const kind = input.forcePublication ? 'first publication' : input.base.worktreeCommit === input.previous.worktreeCommit && input.base.headCommit === input.previous.headCommit && input.base.branch === input.previous.branch ? 'fast-forward' : 'three-way merge';
      return marks.run('sync merge', `${kind} of machine snapshot ${input.machine.worktreeCommit.slice(0, 12)}`, () => options.code.mergeSnapshot(input));
    },
    listSnapshotPaths: (repository, tree) => marks.run('path list', `tree ${tree.slice(0, 12)}`, () => options.code.listSnapshotPaths(repository, tree)),
    changedSnapshotPaths: (repository, before, after) => marks.run('path diff', `tree ${before.slice(0, 12)} to ${after.slice(0, 12)}`, () => options.code.changedSnapshotPaths(repository, before, after)),
  };
  // A failed LFS retention is tried again from 5 s, doubling to 30 minutes, for at most 10 tries (about 85 minutes); after
  // that only work that flushes the outbox anyway (a snapshot change, a cloud write, an open) tries again. Its outbox row
  // stays an LFS root meanwhile, keeping its objects retained.
  const retention = createStoredRetry(options.storage.sql, {
    table: 'runtime_lfs_retention_failures', event: 'lfs_retention_failed', workspaceId: options.identity.workspaceId, firstMs: 5_000, maxMs: 30 * 60_000, attempts: 10, schedule: options.schedule, report: reporting('lfs retention'),
    stopped: (failures, message) => { options.onReport(new Error(`LFS retention stopped retrying after ${failures} failures: ${message}. The workspace's LFS objects stay retained; the next snapshot change tries again.`), 'lfs retention'); },
  });
  // A write whose publication outcome is unknown is finished by a later wake, from 1 s doubling to 5 minutes, for at most
  // 12 tries (about 20 minutes); the main conversation hears how it ended, or that retrying stopped.
  const publications = createStoredRetry(options.storage.sql, {
    table: 'runtime_publication_failures', event: 'cloud_publication_uncertain', workspaceId: options.identity.workspaceId, firstMs: 1_000, maxMs: 5 * 60_000, attempts: 12, schedule: options.schedule, report: reporting('cloud publication'),
    stopped: (failures, message) => {
      const text = `Cloud writes awaiting recovery were not published after ${failures} tries: ${message}. Their changes may be missing from the working copy: read the files and write them again if so.`;
      options.onReport(new Error(text), 'cloud publication');
      options.waitUntil(notice(text).catch(reporting('notice')));
    },
  });
  const saves = new SaveTimes({
    sql: options.storage.sql, report: speed => { options.savesTold?.(speed); },
    // A save's own step is among the marks too.
    others: () => [...marks.running().filter(step => step !== 'sync merge' && step !== 'cloud write'), ...options.background?.() ?? []],
  });
  const cloudFiles = new CloudFileStore(options.storage, attachments, code, options.identity.workspaceId, codeChanged, options.lfs, (checkpoint, publicationId, uncommitted) => retention.run(() => options.retainLfs(checkpoint, publicationId, uncommitted)), options.initialCheckpoint, options.documentMarkdown, options.repositories, saves);
  // The index is the first repository's: search results carry its mount and name the repositories it doesn't cover.
  const codeSearch = new CodeSearchIndex({
    storage: options.storage, source: options.code, repository: artifactsWorkspaceRepository(options.identity.workspaceId), repoKey: '', repositories: cloudFiles.repositories,
    snapshots: { current: () => cloudFiles.snapshot(), distance: (ancestor, descendant, limit) => cloudFiles.snapshotDistance(ancestor, descendant, limit) },
    schedule: options.schedule, report: reporting('code search'), mark: marks.stage,
  });
  const tellConflicts = createConflictNotices({ harness: () => harness, conversationId: () => runtime.root.id, conflicts: () => cloudFiles.conflicts(), code, told: () => publish() });
  /** Every canonical snapshot change republishes the projection, queues indexing for the next alarm, drains the LFS
   * outbox and tells every attached machine except the one whose publication made it. */
  function codeChanged(source?: string) {
    publish(); options.waitUntil(codeSearch.changed());
    options.waitUntil(flushCloudRetention());
    options.waitUntil(tellConflicts().catch(reporting('sync conflict notice')));
    options.snapshotChanged?.(attachments.list().filter(item => item.state !== 'detached' && item.machineId !== source).map(item => item.machineId));
  }
  async function notice(text: string, key?: string, source = 'Machine') {
    await appendNotice(harness, runtime.root.id, text, key, source);
    publish(); await line;
  }
  /** Each failure carries a fresh provider reference, so reporting every retry filled the project's QA list (and with
   * it every workspace's snapshot) at the retry rate. A run of failures is reported once, when it starts. */
  const failureRun = () => {
    let failing = false;
    return { failed(error: unknown) { if (!failing) { failing = true; options.onReport(error, 'cloud publication'); } }, succeeded() { failing = false; } };
  };
  const publishing = failureRun();
  /** Opening and waking flush the outbox. A failed retention has scheduled its own retry and reported itself; any other
   * failure (storage) is reported here. */
  async function flushCloudRetention() {
    try { await cloudFiles.flushRetention(); }
    catch (error) { if (!retention.handled(error)) options.onReport(error, 'lfs retention'); }
  }
  /** Waking finishes writes whose publication outcome was unknown and tells the main conversation how each ended. */
  async function finishPublications() {
    if (!cloudFiles.hasPendingWrites() || publications.stopped()) return;
    try {
      for (const result of await publications.run(() => cloudFiles.finishPendingWrites())) {
        const text = result.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n');
        await notice(result.status === 'completed' ? `A write that was awaiting recovery is published: ${text}` : `A write that was awaiting recovery was not published: ${text}`);
      }
    } catch (error) { if (!publications.handled(error)) options.onReport(error, 'cloud publication'); }
  }
  let definitionFiles: { commits: string; files: AgentDefinitionFile[] } | undefined;
  const loadAgentDefinitions: NonNullable<SessionControlServices['loadAgentDefinitions']> = async () => {
    if (!await cloudFiles.initializeSnapshot()) return [];
    const checkouts = await cloudFiles.checkouts();
    const commits = checkouts.map(({ checkpoint }) => checkpoint.worktreeCommit).join(':');
    if (definitionFiles?.commits === commits) return definitionFiles.files;
    const files = await readAgentDefinitionFiles(options.code, checkouts);
    definitionFiles = { commits, files };
    return files;
  };
  const history = createSessionHistory(options.storage, storage, withdrawn, {
    imageUrl: options.imageUrl, messageAuthors: options.messageAuthors,
    inProgress: async id => (await harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT))?.generation?.message,
    blockCorrections: async id => (await harness.snapshot(BlockCorrectionsDoc, id, BACKGROUND_CONTEXT))?.replies ?? {},
    mediaPins: async id => (await harness.snapshot(MediaPinsDoc, id, BACKGROUND_CONTEXT)) ?? { inputs: {}, replies: {} },
  });
  const recordMessageDecisions = options.recordMessageDecisions;
  const messageDecisions = recordMessageDecisions ? createMessageDecisions(options.storage.sql, recordMessageDecisions) : undefined;
  /** A failed pass keeps its decisions for the next one; it is only logged. */
  const unrecordedDecisions = (error: unknown) => { console.error(JSON.stringify({ event: 'message_decisions_unrecorded', workspaceId: options.identity.workspaceId, error: error instanceof Error ? error.message : String(error) })); };
  const controls = createSessionControls({ ...runtime, ...options.session, words: options.words, setWorkspacePhase: options.setWorkspacePhase, recordDecision: options.recordDecision, loadAgentDefinitions, browser: options.browser, history, admitInference: options.admitInference, ...(messageDecisions ? { holdDecisions: messageDecisions.hold } : {}) });
  const invokeConversationTool = createConversationTools({ ...options, ...runtime, storage, workspaceId: options.identity.workspaceId, ...(options.readDrive ? { readDrive: options.readDrive } : {}), catalog: options.session.catalog, refreshDefinitions: controls.loadDefinitions });
  const automations = createAutomationRequests({ ...options, harness, storage, configureModel: runtime.configureModel, stop: id => runtime.lifecycle.stop(id), async wake() { harness.resume(); options.waitUntil(harness.waitForIdle(BACKGROUND_CONTEXT)); } });
  const replica = createReplicaStore(options.storage);
  const drafts = new WorkspaceDraftStore({
    read: async () => { const value = replica.draft(); return value === undefined ? undefined : JSON.parse(value); },
    write: async value => { replica.commitDraft(value.revision, JSON.stringify(value)); },
  });
  await drafts.initialize();
  options.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_management(request_id TEXT PRIMARY KEY, input TEXT NOT NULL, result TEXT)');
  options.storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_attach_notices(attachment_id TEXT NOT NULL, generation INTEGER NOT NULL, conversation_id TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(attachment_id, generation, conversation_id))');
  let line = Promise.resolve();
  let publicationPending = false, reportDue = false;
  /** Set when the harness begins to close: a rebuild reads the harness, so none starts after that. */
  let closing = false;
  harness.subscribeClose(() => { closing = true; });
  /** The comment lookup's revision the newest rebuild read: a lookup change that leaves it shows nothing new. */
  let lookupRevision = 0;
  // The snapshot is rebuilt from current state at startup (below), from an empty placeholder at the stored cursor so
  // watchers see a newer revision. The delta from that placeholder is not offered to readers: a reader at the stored
  // cursor holds the real snapshot, not the placeholder, so it receives a reset instead.
  let snapshot: RuntimeSnapshot = RuntimeSnapshotSchema.parse({ version: 1, ...options.identity, cursor: replica.cursor(), conversations: [], tasks: [], attachments: [], questions: [], documents: {} });
  let placeholder = true;
  const conversationIds = new Map<string, ConversationId>();
  // Derived snapshot state is cached per conversation/task and refreshed only for records a commit touched, so a
  // rebuild reads O(changed) rows instead of every conversation's 256-entry window and every task on each commit.
  type ConversationView = Omit<RuntimeSnapshot['conversations'][number], 'status' | 'error'> & { failure: string | null; runFailure: string | null; subagent: (SubagentMetadata & { conversationId: string }) | null };
  type TaskView = RuntimeSnapshot['tasks'][number];
  const conversationViews = new Map<string, ConversationView>();
  const dirtyConversations = new Set<ConversationId>();
  const taskViews = new Map<number, { status: StoredTask['state']['status']; view: TaskView }>();
  const dirtyTasks = new Map<number, StoredTask>();
  /** Characters of a task result's JSON its view keeps; a longer result shows as a preview of that length. */
  const TASK_RESULT_PREVIEW = 4096;
  /** What a task's view and its conversation's newest generation read of a task: not its input, and of its result only
   * its JSON's first `TASK_RESULT_PREVIEW + 1` characters (all of it when shorter), so a longer one shows as cut. */
  type TaskSummary = { id: number; kind: string; conversationId: string; owner: string | null; background: boolean; status: StoredTask['state']['status']; outcome: { status: string; error: string | null; reason: string | null } | null; result: string };
  function taskSummary(task: StoredTask): TaskSummary {
    const outcome = task.state.status === 'terminal' || task.state.status === 'completing' ? task.state.outcome : null;
    return { id: Number(task.id), kind: task.kind, conversationId: String(task.conversationId), owner: task.owner === undefined ? null : String(task.owner), background: task.background, status: task.state.status, outcome: outcome && { status: outcome.status, error: outcome.error?.message ?? null, reason: outcome.reason ?? null }, result: JSON.stringify(outcome?.result ?? null) };
  }
  // Each conversation's newest generation and its error when it failed. A generation can fail with no assistant reply
  // (a step before or around the model request threw, as after a reset), which read as idle with no reason at all.
  const latestGenerations = new Map<string, { id: number; failure: string | null }>();
  function noteGeneration(task: TaskSummary): void {
    if (task.kind !== GenerationTask.definition.name) return;
    if ((latestGenerations.get(task.conversationId)?.id ?? -1) > task.id) return;
    const outcome = task.status === 'terminal' ? task.outcome : null;
    // `faulted` is an uncaught throw in a step; `failed` one the generation committed itself (a model error).
    latestGenerations.set(task.conversationId, { id: task.id, failure: outcome?.status === 'failed' || outcome?.status === 'faulted' ? outcome.error : outcome?.status === 'orphaned' ? outcome.reason : null });
  }
  let conversationsLoaded = false;
  let tasksLoaded = false;
  // Agent counts of the last rebuild, read live from tasks and questions.
  let agents: WorkspaceStatusSummary['agents'] = { green: 0, blue: 0, orange: 0, red: 0 };
  let runs: WorkspaceRuns | null = null;
  const TASK_ORDER: Record<StoredTask['state']['status'], number> = { pending: 0, running: 1, waiting: 2, sleeping: 2, completing: 3, terminal: 4 };
  const TERMINAL_TASK_WINDOW = 128;
  /** A conversation's view; without `history` it reads no entries or live state, so it lists no messages. */
  async function conversationView(record: ConversationRecord, read?: { entries: number }, history = true): Promise<ConversationView | undefined> {
    const conversation = await harness.conversation(record.id, BACKGROUND_CONTEXT);
    if (!conversation) return undefined;
    // Pi scans fork-aware entries newest-first; one bounded page includes inherited history.
    // Withdrawn notices take no place in the window: it pages back past them to the newest 256 visible entries.
    const newest: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    if (history) do {
      const page = await conversation.entries({}, 256, cursor, BACKGROUND_CONTEXT);
      for (const entry of page.items) if (newest.length < 256 && !withdrawn.has(String(entry.id))) newest.push(entry);
      cursor = page.next;
    } while (cursor && newest.length < 256);
    const entries = newest.reverse();
    if (read) { const sizes = messageCharacters(entries.flatMap(entry => entry.model ?? [])); read.entries += sizes.characters + sizes.imageCharacters; }
    const parentId = record.parent?.conversationId ?? record.owner?.conversationId;
    const child = (await harness.snapshot(AgentDefinitionContextDoc, record.id, BACKGROUND_CONTEXT))?.child;
    // A block fix step (its input, until a person's or an event's input) shows nothing, and a reply shows with its block
    // corrections (`correctedReply`), as the transcript reader shows them.
    const corrections = history ? (await harness.snapshot(BlockCorrectionsDoc, record.id, BACKGROUND_CONTEXT))?.replies ?? {} : {};
    let fixing = false;
    const shown = entries.flatMap(entry => {
      fixing = BlockFixEntry.is(entry) || (fixing && !UserEntry.is(entry));
      if (fixing && (BlockFixEntry.is(entry) || AssistantEntry.is(entry) || ToolResultEntry.is(entry))) return [];
      const correctionId = corrections[String(entry.id)];
      const correction = correctionId === undefined ? undefined : correctedReply(entry, entries.find(item => Number(item.id) === correctionId));
      return [{ id: entry.id, kind: entry.kind, model: correction?.model ?? entry.model ?? [] }];
    });
    // A rejected model request leaves an empty assistant message; its error is the user's only explanation.
    const latest = shown.flatMap(entry => entry.model).findLast(message => message.role === 'assistant');
    const live = history ? await harness.snapshot(LiveDoc, record.id, BACKGROUND_CONTEXT) : undefined;
    const retry = live?.generation?.retry;
    const ended: RunFailure | undefined = live?.runFailure;
    // Its size changes as pi stores more of it, which republishes the snapshot, so a client reloads the transcript.
    const streamed = live?.generation?.message?.content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : part.type === 'thinking' ? part.thinking.length : 0), 0);
    return {
      id: String(record.id), parentId: parentId === undefined ? null : String(parentId),
      title: child ? child.name : record.id === runtime.root.id ? 'Workspace' : `Agent ${record.id}`,
      failure: latest?.role === 'assistant' && latest.stopReason === 'error' ? providerErrorText(latest.errorMessage ?? 'The model request failed') : null,
      runFailure: ended ? RUN_FAILURE[ended.reason]?.(ended.detail) ?? null : null,
      ...(retry ? { retry: { at: new Date(retry.at).toISOString(), error: providerErrorText(retry.error) } } : {}),
      ...(streamed ? { streamed } : {}),
      subagent: child ? { conversationId: String(record.id), ...child } : null,
      // The snapshot paints the conversation until its transcript page loads, which draws tool results and long rows
      // from stored entries. Dropping tool results and bounding message text keeps the snapshot well under the 1 MB
      // response limit even when large user events (like background command completions) land in the transcript.
      // An addendum reaches the model as a user message, and is nobody's: here it is the system's.
      messages: boundSnapshotMessages(shown.flatMap(entry => entry.model.flatMap<RuntimeSnapshot['conversations'][number]['messages'][number]>((message, index) => message.role === 'toolResult' ? [] : [{ id: `${entry.id}:${index}`, role: entry.kind === ADDENDUM ? 'system' : message.role, content: typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content.flatMap(block => block.type === 'text' ? [{ type: 'text', text: block.text }] : []), createdAt: new Date(message.timestamp).toISOString() }]))),
    };
  }
  async function refreshConversations(): Promise<void> {
    if (!conversationsLoaded) {
      conversationViews.clear();
      // The first load, while the runtime opens, reads the main conversation's newest entries whole (its mark counts
      // them) and lists each subagent from its record alone; a subagent's messages load when it next changes.
      const read = { conversations: 0, entries: 0, views: 0 };
      let cursor: Cursor | undefined;
      do {
        const page = await storage.scanConversations({}, 128, cursor, BACKGROUND_CONTEXT);
        for (const record of page.items) {
          conversationIds.set(String(record.id), record.id);
          opening.update(`rebuilding the snapshot: reading conversation ${String(record.id)} after ${read.conversations} (${megabytes(read.entries)} of entries read, ${megabytes(read.views)} of views)`);
          const view = await conversationView(record, read, record.id === runtime.root.id);
          read.conversations++;
          if (!view) continue;
          conversationViews.set(view.id, view);
          for (const message of view.messages) for (const part of message.content) if (part.type === 'text') read.views += part.text.length;
        }
        cursor = page.next;
      } while (cursor);
      conversationsLoaded = true;
      opening.update(`rebuilding the snapshot: reading tasks and building it from ${read.conversations} conversations (${megabytes(read.entries)} of entries read, ${megabytes(read.views)} of views)`);
    }
    // Commits during this refresh mark again and queue the next rebuild.
    const dirty = [...dirtyConversations];
    dirtyConversations.clear();
    for (const id of dirty) {
      const record = await storage.conversation(id, BACKGROUND_CONTEXT);
      if (record) conversationIds.set(String(record.id), record.id);
      const view = record ? await conversationView(record) : undefined;
      if (view) conversationViews.set(view.id, view);
      else conversationViews.delete(String(id));
    }
  }
  function taskView(task: TaskSummary): TaskView {
    const outcome = task.outcome?.status;
    return { id: String(task.id), kind: task.kind, conversationId: task.conversationId, parentId: task.owner, background: task.background, state: outcome ? outcome === 'completed' ? 'completed' : outcome === 'aborted' ? 'interrupted' : 'failed' : task.status === 'waiting' || task.status === 'sleeping' ? 'waiting' : task.status === 'running' ? 'running' : 'pending', machineId: attachments.runningMachine(`task:${task.id}`) ?? attachments.runningMachine(`tool:${task.id}`), result: task.result.length <= TASK_RESULT_PREVIEW ? RuntimeJsonSchema.parse(JSON.parse(task.result)) : { truncated: true, taskId: String(task.id), preview: task.result.slice(0, TASK_RESULT_PREVIEW) } };
  }
  const TERMINAL_TASK_CHUNK = 8;
  const yieldEventLoop = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  async function refreshTasks(): Promise<void> {
    if (!tasksLoaded) {
      taskViews.clear();
      for (const status of ['pending', 'running', 'waiting', 'sleeping', 'completing'] as const) {
        let taskCursor: Cursor | undefined;
        do {
          const page = await storage.scanTasks({ status }, 32, taskCursor, BACKGROUND_CONTEXT);
          for (const task of page.items) { const summary = taskSummary(task); taskViews.set(summary.id, { status: summary.status, view: taskView(summary) }); noteGeneration(summary); }
          taskCursor = page.next;
          if (taskCursor) await yieldEventLoop();
        } while (taskCursor);
      }
      // On large sparse paged SQLite DBs (>256 MB), reading 128 scattered terminal task rows in one
      // synchronous sql.exec() faults hundreds of cold 4 KB pages sequentially from S3 and can trip
      // the 30 s JS event-loop stall watchdog. First read IDs from the covering `tasks_by_status`
      // index, then fetch rows in small chunks with event-loop yields between batches so the
      // watchdog heartbeat keeps ticking while cold pages hydrate.
      const terminalIds = options.storage.sql.exec<{ id: number }>(
        `SELECT id FROM tasks WHERE status='terminal' ORDER BY id DESC LIMIT ${TERMINAL_TASK_WINDOW}`,
      ).toArray().map(row => row.id);
      for (let offset = 0; offset < terminalIds.length; offset += TERMINAL_TASK_CHUNK) {
        const chunk = terminalIds.slice(offset, offset + TERMINAL_TASK_CHUNK);
        const placeholders = chunk.map(() => '?').join(',');
        const terminal = options.storage.sql.exec<{ id: number; conversationId: number; kind: string; background: number; owner: number | null; outcome: string; error: string | null; reason: string | null; result: string | null }>(
          `SELECT id, record->>'$.conversationId' AS conversationId, record->>'$.kind' AS kind, record->>'$.background' AS background, record->>'$.owner' AS owner, record->>'$.state.outcome.status' AS outcome, record->>'$.state.outcome.error.message' AS error, record->>'$.state.outcome.reason' AS reason, substr(record->'$.state.outcome.result', 1, ${TASK_RESULT_PREVIEW + 1}) AS result FROM tasks WHERE id IN (${placeholders}) ORDER BY id DESC`,
          ...chunk,
        ).toArray();
        reads.record(terminal);
        for (const row of terminal) {
          const summary: TaskSummary = { id: row.id, kind: row.kind, conversationId: String(row.conversationId), owner: row.owner === null ? null : String(row.owner), background: row.background === 1, status: 'terminal', outcome: { status: row.outcome, error: row.error, reason: row.reason }, result: row.result ?? 'null' };
          taskViews.set(summary.id, { status: 'terminal', view: taskView(summary) });
          noteGeneration(summary);
        }
        if (offset + TERMINAL_TASK_CHUNK < terminalIds.length) await yieldEventLoop();
      }
      tasksLoaded = true;
    }
    for (const [id, task] of dirtyTasks) { const summary = taskSummary(task); taskViews.set(id, { status: summary.status, view: taskView(summary) }); noteGeneration(summary); }
    dirtyTasks.clear();
    const terminal = [...taskViews].flatMap(([id, task]) => task.status === 'terminal' ? [id] : []).sort((left, right) => left - right);
    for (const id of terminal.slice(0, Math.max(0, terminal.length - TERMINAL_TASK_WINDOW))) taskViews.delete(id);
    // Dispatch is not a task commit: refresh the assigned machine of live tasks by key lookup.
    for (const [id, task] of taskViews) if (task.status !== 'terminal' && task.status !== 'completing' && task.view.machineId === null) {
      const machineId = attachments.runningMachine(`task:${id}`) ?? attachments.runningMachine(`tool:${id}`);
      if (machineId !== null) task.view = { ...task.view, machineId };
    }
  }
  /** The one status summary of the workspace: every surface reads this, nothing else derives status. */
  function workspaceStatus(code: RuntimeGitCheckpoint | null): RuntimeWorkspaceStatus {
    const conflicts = code?.conflicts ?? [];
    const cloud = { version: code?.worktreeCommit ?? null, conflicts };
    const machines = attachments.list().filter(item => item.state !== 'detached').map(item => {
      // `code` and `cloud.version` are the first repository's, so `unapplied` compares the first repository's version.
      const materialized = item.executionObservation?.materializedCommit ?? null;
      return {
        machineId: item.machineId, attachmentId: item.attachmentId, generation: item.generation,
        online: isAttachmentOnline(item), ready: isAttachmentReady(item),
        setup: item.cache?.setup ?? [],
        sync: { lastSyncAt: item.cache?.lastSyncAt ?? null, unsent: item.cache?.unsent ?? null, unapplied: code !== null && materialized !== null && materialized !== code.worktreeCommit, problem: item.cache?.syncProblem ?? item.failure?.message ?? null, outOfStep: attachmentOutOfStep(item), conflicts },
        kept: item.cache?.kept ?? null,
        waiting: item.cache?.waiting ?? null,
        onlyHere: item.cache?.onlyHere ?? null,
      };
    });
    return { summary: workspaceStatusSummary(agents, runs, { cloud, machines }), cloud, machines };
  }
  async function rebuild() {
    const inspection = await harness.inspect(BACKGROUND_CONTEXT);
    await refreshConversations();
    await refreshTasks();
    const questions = await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT);
    // Working means a live task right now, never a flag an earlier rebuild stored; a blocked task cannot run.
    // The newest generation decides; the transcript's failed reply speaks only for a conversation whose generations
    // are past the loaded task window.
    const views = [...conversationViews.values()].map(view => {
      // pi's reason for the newest unanswered run says more than its generation's outcome (a turn limit, a restart loop).
      const generation = latestGenerations.get(view.id);
      const failure = view.runFailure ?? (generation === undefined ? view.failure : generation.failure === null ? null : providerErrorText(generation.failure));
      return { ...view, failure };
    });
    const activity = agentActivity({ conversations: views, tasks: inspection.tasks.flatMap(task => task.state.kind === 'blocked' ? [] : [{ conversationId: String(task.record.conversationId), background: task.record.background }]), questions: questions?.items ?? [] });
    agents = agentCounts(views, activity);
    const rootId = String(runtime.root.id);
    runs = activity.get(rootId) !== 'idle' ? null : workspaceRuns({
      rootId, activity, agents: new Map(views.flatMap(view => view.id === rootId ? [] : [[view.id, { name: view.title, since: view.messages.findLast(message => message.role === 'user')?.createdAt ?? null }]])),
      commands: await commandsLeftRunning(harness, inspection.tasks.flatMap(task => task.state.kind === 'blocked' ? [] : [task.record]), BACKGROUND_CONTEXT),
    });
    const conversations: RuntimeSnapshot['conversations'] = [];
    const subagents: JsonValue[] = [];
    // A subagent waiting for a run slot is idle; the agents document says it is queued.
    const queued = new Set((await harness.snapshot(SubagentRunQueueDoc, BACKGROUND_CONTEXT))?.queue.map(item => item.conversationId));
    for (const { failure, runFailure: _runFailure, subagent, ...view } of views) {
      const state = conversationStatus(activity.get(view.id) ?? 'idle');
      conversations.push({ ...view, status: state, ...(state === 'failed' && failure ? { error: failure } : {}) });
      if (subagent) subagents.push(queued.has(view.id) ? { ...subagent, queued: true } : subagent);
    }
    const tasks = [...taskViews].sort(([leftId, left], [rightId, right]) => TASK_ORDER[left.status] - TASK_ORDER[right.status] || leftId - rightId).map(([, task]) => task.view);
    const workspace = await harness.snapshot(WorkspaceDoc, BACKGROUND_CONTEXT);
    const committedCode = await cloudFiles.snapshot();
    const status = workspaceStatus(committedCode ?? null);
    // The staged comments and answers, the lookup's revision (a reader asks the lookup again, `commentLookup`, when it
    // moves) and where the main conversation's comment window starts.
    const [staged, lookup, commentTurns] = await Promise.all([harness.snapshot(StagedCommentsDoc, BACKGROUND_CONTEXT), harness.snapshot(CommentLookupDoc, BACKGROUND_CONTEXT), commentWindow(harness, storage, runtime.root.id)]);
    lookupRevision = lookup?.revision ?? 0;
    const comments: CommentsDocument = { staged: staged?.items ?? [], answers: staged?.answers ?? [], taken: staged?.taken ?? [], lookupRevision, window: commentTurns[0] ?? null };
    const next = RuntimeSnapshotSchema.parse({ version: 1, ...options.identity, cursor: snapshot.cursor + 1, conversations, tasks, attachments: attachments.list(), questions: questions?.items ?? [], documents: { 'gitspace.workspace': workspace ?? null, 'gitspace.agents': subagents, 'gitspace.code': committedCode ?? null, 'gitspace.status': status, 'gitspace.draft': drafts.snapshot(), 'gitspace.comments': comments, 'gitspace.browsers': options.browsers ? await options.browsers() : null } });
    // The cursor always advances, so the projection's changes are its difference from `snapshot` at the next cursor.
    const changes = diffRevisions({ ...snapshot, cursor: next.cursor }, next);
    const owed = Boolean(options.statusOwed?.()) || reportDue;
    reportDue = false;
    // An unchanged projection publishes nothing unless the host still owes a status delivery to the account index, or
    // its report changed.
    if (changes.length === 0 && !owed) return;
    const publishedSnapshot = changes.length > 0 ? next : snapshot;
    if (changes.length > 0) {
      // A replacement carries the new cursor; other changes are followed by it.
      const ops: Op[] = changes[0]?.[0] === 'r' ? changes : [...changes, ['s', ['cursor'], next.cursor]];
      const event = RuntimeWatchEventSchema.parse({ type: 'delta', baseCursor: snapshot.cursor, cursor: next.cursor, ops });
      replica.commit(next.cursor, placeholder ? null : JSON.stringify(event));
      placeholder = false;
    }
    const root = conversationViews.get(rootId), failure = standingFailure(rootId, views, activity);
    const [agent, controls, plan, todos] = await Promise.all([runtime.root.agent(BACKGROUND_CONTEXT), harness.snapshot(SessionControlsDoc, runtime.root.id, BACKGROUND_CONTEXT), harness.snapshot(PlanDoc, runtime.root.id, BACKGROUND_CONTEXT), harness.snapshot(TodosDoc, runtime.root.id, BACKGROUND_CONTEXT)]);
    const waiting = workspaceWaiting({
      rootId, agents: new Map(views.flatMap((view): [string, string][] => view.id === rootId ? [] : [[view.id, view.title]])), questions: questions?.items ?? [],
      automationOf: options.automationOf,
      setupApproval: options.setupApproval, setupEnded: options.setupEnded, setUpBefore: options.setUpBefore, repliedAt: root?.messages.findLast(message => message.role === 'assistant')?.createdAt ?? null,
      failure, machines: status.machines, attachments: attachments.list(), conflicts: status.cloud.conflicts,
    });
    const replied = root?.messages.findLast(message => message.role === 'assistant' && message.content.length > 0);
    const reply = replied?.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n') ?? null;
    // A view message's id is `entryId:index`, the history ordinal `entryId * 1024 + index`.
    const [replyEntry, replyIndex] = replied?.id.split(':').map(Number) ?? [];
    options.published?.(publishedSnapshot, {
      summary: status.summary, phase: workspace?.phase ?? null,
      waiting, planStep: workspacePlanStep(plan), todo: workspaceTodo(todos?.items ?? []), repliedAt: replied?.createdAt ?? null,
      failure,
      lastReply: reply ? reply.slice(0, 280) : null,
      lastReplySource: reply && replyEntry !== undefined && replyIndex !== undefined ? { conversationId: rootId, ordinal: replyEntry * 1024 + replyIndex, characters: reply.length } : null,
      lastActivityAt: views.flatMap(view => view.messages.map(message => message.createdAt)).sort().at(-1) ?? null,
      model: agent.model ? { role: controls?.role ?? null, provider: agent.model.provider, id: agent.model.modelId } : null,
      code: committedCode ? { branch: committedCode.branch ?? null, headCommit: committedCode.headCommit ?? null, uncommitted: committedCode.worktreeCommit !== committedCode.headCommit } : null,
    }, reply);
    if (changes.length > 0) snapshot = next;
  }
  function publish(report?: 'report') {
    if (report) reportDue = true;
    // Keep at most one rebuild queued behind the active one. Commits during a rebuild
    // queue its successor; readers await a finite captured publication, not future work.
    // Once the harness is closing no rebuild is queued or started, and one it cuts short ends without a snapshot: its
    // reads fail with "Session is closed", and no reader remains for what it would publish.
    if (publicationPending || closing) return;
    publicationPending = true;
    const next = line.catch(error => { publishing.failed(error); }).then(async () => {
      publicationPending = false;
      if (closing) return;
      await reads.within('rebuild', rebuild).catch((error: unknown) => { if (!closing) throw error; });
      publishing.succeeded();
    });
    line = next;
    options.waitUntil(next);
  }
  /** When the last turn-end estimate ran: a turn ending within `MEMORY_ESTIMATE_INTERVAL_MS` of it logs only that it was
   * skipped, and its requests and storage reads count in the next estimate. */
  let turnEstimatedAt = Number.NEGATIVE_INFINITY;
  /** One line when the runtime opens and one each time a conversation's turn ends: what this object holds, by holder
   * (memory-estimate.ts), and since the previous line the model requests and the rows and bytes storage returned
   * (storage-reads.ts); the wake line's reads are the open's, and it says why the object opened (wake-record.ts). Every
   * line names the runtimes open in this isolate and the sum of their latest estimates (isolate-runtimes.ts). A failed
   * estimate is only logged. */
  async function logMemory(phase: 'wake' | 'turn-end', conversationId?: string) {
    const heading = { event: 'workspace_memory_estimate', workspaceId: options.identity.workspaceId, projectId: options.identity.projectId, phase, ...(conversationId === undefined ? {} : { conversationId }) };
    if (phase === 'turn-end') {
      wake.turnEnded();
      if (Date.now() - turnEstimatedAt < MEMORY_ESTIMATE_INTERVAL_MS) { console.info(JSON.stringify({ ...heading, skipped: 'busy', ...isolateRuntimes() })); return; }
      turnEstimatedAt = Date.now();
    }
    try {
      const host = await options.memoryHolders?.() ?? {};
      const started = performance.now();
      const live = new Set(snapshot.conversations.flatMap(item => item.status === 'running' || item.status === 'waiting' ? [item.id] : []));
      let contexts = 0;
      for (const [id, characters] of contextCharacters) {
        if (live.has(id)) contexts += characters;
        else contextCharacters.delete(id);
      }
      // The views come before the snapshot built from them, so the text they share counts as theirs.
      const estimate = estimateMemory({ conversationViews, taskViews, snapshot, watchDeltas: replica.retained(), withdrawnNotices: withdrawn.ids, agentDefinitions: definitionFiles, latestGenerations, ...host });
      const estimateMs = Math.round((performance.now() - started) * 100) / 100;
      const totalBytes = contexts + estimate.totalBytes;
      resident.estimated(totalBytes);
      console.info(JSON.stringify({
        ...heading,
        holders: { conversationContexts: contexts, ...estimate.holders }, totalBytes,
        conversations: conversationViews.size, tasks: taskViews.size, requests: requestLoad.take(), reads: reads.take(), ...(phase === 'wake' ? { reopen: wake.reopen } : {}),
        databaseBytes: options.storage.sql.databaseSize, visited: estimate.visited, truncated: estimate.truncated, estimateMs, ...isolateRuntimes(),
      }));
    } catch (error) {
      console.error(JSON.stringify({ event: 'workspace_memory_estimate_failed', workspaceId: options.identity.workspaceId, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  async function turnOf(record: InputSubmission): Promise<RuntimeTurn> {
    if (record.status === 'queued') return { state: 'queued' };
    if (record.status === 'placed') return { state: 'running' };
    if (record.status === 'done') {
      const answer = (await storage.entry(runtime.root.id, record.answer, BACKGROUND_CONTEXT))?.entry;
      const replies = (answer?.model ?? []).flatMap((message, index) => message.role === 'assistant' ? [{ index, text: textParts(message.content) }] : []);
      const reply = replies.map(item => item.text).join('\n').trim();
      const first = replies.find(item => item.text.trim());
      // A reply holding a required block ask stopped the turn for the person: the turn asked, and says what. Its question
      // is posted only after the reply's commit, too late for a report that waits on it.
      const asked = replyQuestion(reply);
      const text = (asked ?? reply).slice(0, REPORT_CHARACTERS) || null;
      return { state: 'ended', outcome: asked === null ? 'finished' : 'asked', text, source: reply && first ? { conversationId: String(runtime.root.id), ordinal: Number(record.answer) * 1024 + first.index, characters: reply.length } : null };
    }
    const why = typeof record.detail === 'string' ? providerErrorText(record.detail) : UNANSWERED_INPUT[record.reason] ?? record.reason;
    return { state: 'ended', outcome: record.reason === 'withdrawn' ? 'withdrawn' : 'failed', text: why.slice(0, REPORT_CHARACTERS), source: null };
  }
  /** pi settles a run's inputs as the run ends, so a submission names exactly the turn it started. */
  function turnChanged(record: SubmissionRecord) {
    const report = options.turnChanged;
    if (!report || record.type !== 'input' || record.requestId === undefined || record.conversationId !== runtime.root.id) return;
    const requestId = record.requestId;
    if (record.status === 'placed') report(requestId, { state: 'running' });
    else if (record.status === 'done' || record.status === 'unanswered') options.waitUntil(turnOf(record).then(turn => report(requestId, turn)).catch(reporting('workspace report')));
  }
  harness.observeCommits({ end() {}, advance(publication) {
    let ended: string | undefined;
    for (const change of publication.changes) {
      if (change.type === 'entry') dirtyConversations.add(change.value.conversationId);
      else if (change.type === 'conversation') dirtyConversations.add(change.value.id);
      else if (change.type === 'task') dirtyTasks.set(Number(change.value.id), change.value);
      else if ((change.type === 'document' || change.type === 'document.copy') && change.conversationId !== undefined) dirtyConversations.add(change.conversationId);
      else if (change.type === 'submission') {
        turnChanged(change.value);
        if (change.value.type === 'input' && (change.value.status === 'done' || change.value.status === 'unanswered')) ended ??= String(change.value.conversationId);
        const recording = messageDecisions?.submissionChanged(change.value);
        if (recording) options.waitUntil(recording.catch(unrecordedDecisions));
      }
    }
    // A stored-entry follow-up that posted nothing and left the comment lookup's revision (`followStoredEntries` moves
    // the marks after every commit that stores entries) changes nothing the snapshot shows: no rebuild.
    if (publication.changes.some(change => change.type !== 'document' || change.kind !== 'change' || !(change.record.kind === BlockAsksDoc.definition.kind || (change.record.kind === CommentLookupDoc.definition.kind && change.value.revision === lookupRevision)))) publish();
    // Measured once the publication that shows the ended turn is built.
    if (ended !== undefined) {
      const conversationId = ended;
      options.waitUntil(line.catch(() => {}).then(() => logMemory('turn-end', conversationId)));
    }
  } });
  opening.update('flushing cloud retention');
  await flushCloudRetention();
  opening.update('rebuilding the snapshot');
  await reads.within('rebuild', rebuild);
  options.waitUntil(logMemory('wake'));
  async function conversation(id?: string) {
    if (id === undefined) return runtime.root;
    const canonical = conversationIds.get(id) ?? await history.conversation(id);
    const value = await harness.conversation(canonical, BACKGROUND_CONTEXT);
    if (!value) throw new Error('Runtime conversation no longer exists');
    return value;
  }
  return {
    harness, attachments, cloudFiles, codeSearch, toolResults, saves,
    invokeConversationTool,
    async browserConversation(conversationId) {
      const target = await conversation(conversationId);
      const record = await storage.conversation(target.id, BACKGROUND_CONTEXT);
      if (!record) throw new Error('Browser conversation no longer exists');
      const root = record.id === runtime.root.id && record.owner === undefined;
      return { id: record.id, root, tools: root ? null : (await harness.snapshot(AgentDefinitionContextDoc, record.id, BACKGROUND_CONTEXT))?.child?.tools ?? [] };
    },
    async manage(input) {
      const fingerprint = JSON.stringify([input.tool, input.args]);
      const prior = options.storage.sql.exec<{ input: string; result: string | null }>('SELECT input,result FROM runtime_management WHERE request_id=?', input.requestId).toArray()[0];
      if (prior) {
        if (prior.input !== fingerprint) throw new Error('Management request identity changed');
        if (prior.result !== null) return RuntimeToolResultSchema.parse(JSON.parse(prior.result));
        return { requestId: input.requestId, attemptId: `management:${input.requestId}`, status: 'interrupted', content: [{ type: 'text', text: 'This request has an unresolved prior attempt; it was not relaunched.' }] };
      }
      options.storage.sql.exec('INSERT INTO runtime_management(request_id,input) VALUES(?,?)', input.requestId, fingerprint);
      const result = await options.tools.invoke({ tool: input.tool, args: input.args, conversationId: String(runtime.root.id), taskId: `management:${input.requestId}`, requestId: input.requestId, attemptId: `management:${input.requestId}`, replay: 'unsafe', signal: AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS[input.tool]) });
      options.storage.sql.exec('UPDATE runtime_management SET result=? WHERE request_id=?', JSON.stringify(result), input.requestId);
      return result;
    },
    automationSubmit: input => runtime.lifecycle.runWhileActive(String(runtime.root.id), () => automations.submit(input)),
    automationCancel: automations.cancel,
    automationUpdate: automations.update,
    async transcript(conversationId, format, range) {
      return reads.within('transcript', async () => transcriptResponse(storage, await conversation(conversationId), withdrawn, format, range));
    },
    async historySearch(request) {
      if (request.conversationId === undefined) return historySearch.search(request, null);
      let target: Conversation;
      try { target = await conversation(request.conversationId); }
      catch { throw new Error(`Conversation ${request.conversationId} is not in workspace ${options.identity.workspaceId}`); }
      return historySearch.search(request, [target.id]);
    },
    async exportContext(input) {
      if (input.handoff.mode === 'clone') {
        return exportCloneContext({ harness, storage, conversationId: runtime.root.id, sourceWorkspaceId: options.identity.workspaceId, sourceWorkspaceName: input.sourceWorkspaceName, withdrawn: withdrawn.ids, context: BACKGROUND_CONTEXT });
      }
      const { mode: _mode, ...selection } = input.handoff;
      const built = await buildSelectedContext({ storage, conversationId: runtime.root.id, selection, sourceWorkspaceId: options.identity.workspaceId, sourceWorkspaceName: input.sourceWorkspaceName, isRootConversation: true, withdrawn: withdrawn.ids, ...(options.readDrive ? { readDrive: options.readDrive } : {}), context: BACKGROUND_CONTEXT });
      return { kind: 'select', sourceWorkspaceId: options.identity.workspaceId, sourceWorkspaceName: input.sourceWorkspaceName, sourceConversationId: String(runtime.root.id), untilEntryId: built.untilEntryId, text: built.text, entryCount: built.entryCount, driveCount: built.driveCount };
    },
    async importContext(payload) {
      const imported = await importWorkspaceContext({ harness, storage, conversationId: runtime.root.id, payload, context: BACKGROUND_CONTEXT });
      if (imported.imported) { publish(); await line; }
      return imported;
    },
    async snapshotCommit(raw, save) {
      const input = RuntimeSnapshotCommitInputSchema.parse(raw);
      const authorize = () => {
        const attachment = attachments.list().find(item => item.attachmentId === input.attachmentId && item.generation === input.generation && item.state !== 'detached');
        if (!attachment) throw new Error('Snapshot publication requires an authorized cache');
        if (attachment.projectId !== input.projectId || attachment.workspaceId !== input.workspaceId) throw new Error('Snapshot identity mismatch');
        return attachment;
      };
      const attachment = authorize();
      const { takesLargeFiles, namesUncommitted } = input;
      const checkpoint = await cloudFiles.commitMachine(input.checkpoint, input.previousWorktreeCommit, attachment.machineId, authorize, input.repoId, save, { takesLargeFiles, namesUncommitted });
      await options.storage.sync();
      publish(); await line; save?.mark('publish');
      return { accepted: true, cursor: snapshot.cursor, checkpoint };
    },
    lfsRoots: () => cloudFiles.lfsRoots(),
    reconcileLfsSources: objects => cloudFiles.reconcileLfsSources(objects),
    async session(conversationId, command, canApprove = false, deviceId, by, starter = null) {
      if (deviceId !== undefined && command.type === 'prompt') options.personPrompted?.();
      const clearsDraft = deviceId !== undefined && command.type === 'prompt' && command.draftRevision !== undefined && (conversationId === undefined || conversationId === String(runtime.root.id));
      const wakesTasks = ['prompt', 'answerAsk', 'compact', 'promoteQueuedMessage', 'resume', 'continue'].includes(command.type);
      const result = await controls.execute(conversationId, command, canApprove, deviceId, by, starter);
      if (clearsDraft && command.type === 'prompt' && command.draftRevision !== undefined) { await drafts.clear(command.draftRevision, deviceId, command.draftText); publish(); await line; }
      if (wakesTasks) harness.resume();
      return result;
    },
    async asks(conversationId) {
      const id = String((await conversation(conversationId)).id);
      return ((await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items ?? []).some(question => question.conversationId === id && question.kind !== 'script-approval' && questionState(question) === 'open');
    },
    notice,
    async othersNotice({ requestId, text, source, author }) {
      await runtime.lifecycle.line(String(runtime.root.id), { requestId, author, entry: 'gitspace.machine-notice', data: { source }, text });
      publish(); await line;
    },
    async turn(requestId) {
      const record = await storage.submissionByRequest(runtime.root.id, requestId, BACKGROUND_CONTEXT);
      return record?.type === 'input' ? turnOf(record) : null;
    },
    async commentTurns() {
      return { conversationId: String(runtime.root.id), turns: await commentWindow(harness, storage, runtime.root.id) };
    },
    async turnItems(requestId, limit) {
      const record = await storage.submissionByRequest(runtime.root.id, requestId, BACKGROUND_CONTEXT);
      if (record?.type !== 'input' || record.entry === undefined) return [];
      // The turn runs from its placed input to its answer; entries after the answer belong to later turns.
      // Twice the entries: the system prompts requests recorded show nothing.
      const page = await runtime.root.entries({ minEntryId: record.entry, ...(record.status === 'done' ? { maxEntryId: record.answer } : {}) }, limit * 2, undefined, BACKGROUND_CONTEXT);
      return page.items.filter(entry => !withdrawn.has(String(entry.id))).reverse().flatMap(entry => (entry.model ?? []).flatMap(turnItem)).slice(-limit);
    },
    async workspaceReport(report, onDone) {
      // An ask names the workspace's id, which the project agent's `questions` and `answer` take.
      // A cut reply says how long it is and the history_read call for the whole; a question names where it is listed.
      const text = `Workspace ${report.name} ${REPORT_VERB[report.outcome]}${report.excerpt ? `: ${cutForAgent(report.excerpt, REPORT_CHARACTERS, { workspaceId: report.workspaceId, source: report.source })}` : '.'}${report.outcome === 'asked' ? ` (space_workspace questions, workspaceId ${report.workspaceId}, lists it.)` : ''}`;
      const event = { requestId: `workspace:${report.workspaceId}:${report.requestId}`, sender: { id: report.workspaceId, name: report.name }, text, payload: report };
      // The report arrives inside the reporting workspace's request. Started here, the project agent's turn would run one
      // level deeper than that workspace, which the project agent started one level deeper than itself: a project agent
      // that kept starting workspaces and being woken by them hit Cloudflare's subrequest depth limit (2026-11-02,
      // "Subrequest depth limit exceeded" in space_workspace status). Its turn starts from its own alarm (`wake`).
      if (onDone === 'wake') {
        await runtime.lifecycle.enqueue({ ...event, conversationId: String(runtime.root.id), kind: 'workspace' });
        await options.schedule(Date.now());
      }
      else await runtime.lifecycle.line(String(runtime.root.id), { requestId: event.requestId, author: report.name, entry: WORKSPACE_REPORT_ENTRY, data: event, text });
      publish(); await line;
    },
    async projectQuestions() {
      await line;
      const rootId = String(runtime.root.id);
      const questions = (await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items ?? [];
      return questions.filter(item => questionState(item) === 'open').map((item): ProjectQuestion => {
        const kind = projectQuestionKind(item);
        const conversation = item.conversationId === rootId ? 'main' : conversationViews.get(item.conversationId)?.subagent?.name ?? item.conversationId;
        const card = item.mcpElicitation;
        // An MCP server's form is answered in a person's place unless it looks like it asks for a secret.
        const form = card?.request.mode === 'form' && !card.secretLooking ? card.request.requestedSchema : undefined;
        return { id: item.id, conversation, kind, prompt: item.prompt, choices: item.choices, answerable: kind === 'ask' || form !== undefined, why: kind === 'ask' || form ? null : PERSON_DECIDES[kind], ...form ? { form } : {} };
      });
    },
    async projectAnswer(input) {
      const answer = input.answers.map(item => ({ id: item.id, selectedOptions: [...item.selectedOptions], customInput: item.customInput }));
      const questions = (await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items ?? [];
      const current = questions.find(item => item.id === input.questionId);
      if (!current) throw new Error(`Question ${input.questionId} is not one this workspace's agents asked`);
      if (questionState(current) !== 'open') {
        // A delivery retried after the first one landed finds its own answer.
        const by = input.by.by === 'stack-head' ? input.by.workspaceId : input.by.by;
        const answeredBy = current.answeredBy?.by === 'stack-head' ? current.answeredBy.workspaceId : current.answeredBy?.by;
        if (answeredBy === by && (current.kind === 'mcp-elicitation' || JSON.stringify(current.answer) === JSON.stringify(answer))) return { delivered: true };
        return { delivered: false, reason: questionRefusal(current, questions) };
      }
      const at = new Date().toISOString();
      await runtime.lifecycle.closeQuestion(input.questionId, input.starter, async (question, tx) => {
        const kind = projectQuestionKind(question);
        const answeredBy = { ...input.by, at, for: input.for };
        // `mcpElicitationResult` refuses what an agent may not answer: a link, or a form that looks like it asks for a secret.
        if (kind === 'mcp-elicitation') return { closure: await answerMcpElicitation(tx, question, mcpElicitationResult(question, input.answers, { by: 'agent', answeredBy }), { by: 'agent', answeredBy }), value: undefined };
        if (kind !== 'ask') throw new Error(`Question ${input.questionId} is a ${kind}, not a plain question. ${PERSON_DECIDES[kind]} Only plain questions (ask) and MCP servers' forms are answered in a person's place.`);
        const stray = input.answers.find(item => item.id !== question.id);
        if (stray) throw new Error(`Each answer's id is the question's id, ${question.id}; ${stray.id} is not`);
        const unknown = question.choices.length > 0 ? input.answers.flatMap(item => item.selectedOptions).filter(option => !question.choices.includes(option)) : [];
        if (unknown.length > 0) throw new Error(`${unknown.join(', ')} ${unknown.length === 1 ? 'is not one of its choices' : 'are not its choices'}: ${question.choices.join(', ')}`);
        if (input.answers.every(item => item.selectedOptions.length === 0 && !item.customInput?.trim())) throw new Error('An answer selects a choice or writes customInput');
        return { closure: { answer, answeredBy }, value: undefined };
      });
      publish(); await line;
      return { delivered: true };
    },
    async proposalDecided(input) {
      const asked = (await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.findLast(item => item.id.startsWith(input.card) && questionState(item) === 'open');
      if (!asked) return;
      await runtime.lifecycle.closeQuestion(asked.id, input.starter, async () => ({ closure: { answer: { approved: input.approved }, text: input.text }, value: undefined }));
      publish(); await line;
    },
    async scriptDecided(input) {
      const questionId = scriptQuestionId(input.scriptId, input.n);
      const asked = (await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => item.id === questionId);
      if (!asked || questionState(asked) !== 'open') return;
      await runtime.lifecycle.closeQuestion(questionId, input.starter, async () => ({ closure: { answer: input.outcome, text: input.text }, value: undefined }));
      publish(); await line;
    },
    async siteQuestion(questionId) {
      const asked = (await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => item.id === questionId);
      return asked?.site && questionState(asked) === 'open' ? asked.site : null;
    },
    async siteAnswered({ questionId, choice, text, starter }) {
      const asked = (await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => item.id === questionId);
      if (!asked?.site || questionState(asked) !== 'open') return;
      await runtime.lifecycle.closeQuestion(questionId, starter, async () => ({ closure: { answer: [choice], text }, value: undefined }));
      publish(); await line;
    },
    noticeWhenReady(input) {
      options.storage.sql.exec('INSERT OR IGNORE INTO runtime_attach_notices(attachment_id,generation,conversation_id,label) VALUES(?,?,?,?)', input.attachmentId, input.generation, input.conversationId, input.label);
    },
    async browserEvent(event) {
      await runtime.lifecycle.deliver({ ...event, conversationId: String(runtime.root.id) });
      publish(); await line;
    },
    secureInputOpen: (questionId, requestId) => secureInputOpen(harness, questionId, requestId),
    async secureInputSettled(questionId, requestId, answer, starter) {
      await settleSecureInput(runtime.lifecycle, questionId, requestId, answer, starter);
      publish(); await line;
    },
    async cacheReady(attachmentId, generation, labelOf) {
      const attachment = attachments.list().find(item => item.attachmentId === attachmentId && item.generation === generation && item.state === 'ready');
      if (!attachment) return;
      const waiting = options.storage.sql.exec<{ conversation_id: string; label: string }>('SELECT conversation_id,label FROM runtime_attach_notices WHERE attachment_id=? AND generation=?', attachmentId, generation).toArray();
      options.storage.sql.exec('DELETE FROM runtime_attach_notices WHERE attachment_id=? AND generation=?', attachmentId, generation);
      for (const row of waiting) {
        try { await runtime.lifecycle.deliver({ conversationId: row.conversation_id, requestId: `machine-ready:${attachmentId}:${generation}`, kind: 'machine-ready', text: `Machine ${row.label} is attached and ready. Retry the calls that were waiting for it.` }); }
        catch (error) { options.onReport(error, 'machine ready'); }
      }
      // What stayed on a machine the workspace has left is told once, to whoever has it next.
      const elsewhere = filesLeftOnMachines(attachments.list()).filter(({ attachment: other }) => other.state === 'detached' && other.machineId !== attachment.machineId);
      if (!attachment.lfsRestored?.length && !elsewhere.length) return;
      const said = await Promise.all(elsewhere.map(async ({ attachment: other, left }) => ({ key: `left:${other.attachmentId}`, text: filesLeftText(left, await labelOf(other.machineId)) })));
      await harness.commit(async tx => {
        const seen = await tx.doc(CacheNoticesDoc);
        const key = `${attachmentId}:${generation}`, parts: string[] = [];
        const handoff = seen.seen[key] ? [] : (attachment.lfsRestored ?? []).filter(item => item.outcome !== 'pointer');
        const pointers = seen.seen[key] ? [] : (attachment.lfsRestored ?? []).filter(item => item.outcome === 'pointer');
        if (handoff.length > 0) {
          parts.push(`LFS handoff to ${attachment.machineId}:\n${handoff.map(item => `${item.path}: ${item.outcome === 'committed' ? 'restored committed content' : 'omitted'}`).join('\n')}${said.length ? '' : '\nHeld-back local changes remain on the previous machine.'}`);
        }
        if (pointers.length > 0) {
          parts.push(`LFS warning on ${attachment.machineId}: ${pointers.length} LFS ${pointers.length === 1 ? 'object' : 'objects'} could not be downloaded and ${pointers.length === 1 ? 'was' : 'were'} left as ${pointers.length === 1 ? 'a pointer file' : 'pointer files'}:\n${pointers.map(item => `- ${item.path}`).join('\n')}`);
        }
        const untold = said.filter(item => !seen.seen[item.key]);
        if (untold.length > 0) parts.push(untold.map(item => item.text).join('\n'));
        if (!parts.length) return;
        await tx.appendEntry(runtime.root.id, { kind: 'gitspace.lfs-restored', model: [{ role: 'user', content: parts.join('\n\n'), timestamp: Date.now() }] });
        seen.seen[key] = true;
        for (const item of untold) seen.seen[item.key] = true;
      }, BACKGROUND_CONTEXT);
      publish(); await line;
    },
    async processExited(daemon) {
      await harness.commit(async tx => { recordProcessExit(await tx.doc(ProcessExitsDoc), daemon, Date.now()); }, BACKGROUND_CONTEXT);
      harness.resume();
    },
    async publicationUncertain(error) {
      if (publications.stopped()) publications.clear();
      await publications.failed(error);
    },
    async machineReconnected() {
      await harness.commit(async tx => { recordMachineReconnection(await tx.doc(ProcessExitsDoc)); }, BACKGROUND_CONTEXT);
      harness.resume();
    },
    async status() { return workspaceStatus(await cloudFiles.snapshot() ?? null); },
    async snapshot() { await line; return snapshot; },
    async saveDraft(input, deviceId) {
      const result = await drafts.save(input, deviceId);
      publish(); await line;
      return result;
    },
    async submit(input: RuntimeSubmitInput, deviceId) {
      if (deviceId !== undefined) options.personPrompted?.();
      const target = await conversation(input.conversationId);
      if ((await harness.snapshot(AgentDefinitionContextDoc, target.id, BACKGROUND_CONTEXT))?.child) throw new Error('User messages must target the workspace main conversation');
      await controls.loadDefinitions(target);
      // Where this input's entry lands in history: its own entry when a retry finds it placed, else after the
      // conversation's newest entry now (a queued input lands later still), so reading from here finds it and what follows.
      const placed = await storage.submissionByRequest(target.id, input.requestId, BACKGROUND_CONTEXT);
      const newest = placed?.type === 'input' && placed.entry !== undefined ? undefined : (await target.entries({}, 1, undefined, BACKGROUND_CONTEXT)).items[0];
      const historyFrom = placed?.type === 'input' && placed.entry !== undefined ? Number(placed.entry) * 1024 : newest === undefined ? 0 : (Number(newest.id) + 1) * 1024;
      await runtime.lifecycle.userInput(String(target.id), async () => {
        const selection = (await harness.snapshot(SessionControlsDoc, target.id, BACKGROUND_CONTEXT))?.selection ?? { kind: 'default' as const };
        const admitted = await options.admitInference({ conversationId: String(target.id), requestId: input.requestId, selection });
        await runtime.configureModel(target.id, admitted);
        await applyInferenceThinking(target, admitted);
        // A person's message (one sent from a device) replies to the conversation's open questions, in the commit that
        // takes it, once: a retry of a message already taken closes none. An input with no device (the project agent's
        // instruction, a machine's) closes none.
        await target.commit(async tx => {
          if (deviceId !== undefined && placed === undefined) await closeRepliedQuestions(tx, target.id, [], input.requestId);
          await target.submit(tx, { type: 'input', content: input.text, requestId: input.requestId, whenBusy: input.whenBusy ?? 'followUp' });
        }, BACKGROUND_CONTEXT);
      });
      if (deviceId !== undefined && input.draftRevision !== undefined && target.id === runtime.root.id) { await drafts.clear(input.draftRevision, deviceId, input.draftText); publish(); }
      await line;
      return { accepted: true as const, cursor: snapshot.cursor, conversationId: String(target.id), historyFrom };
    },
    async cancel(input: RuntimeCancelInput) { await runtime.lifecycle.stop(String((await conversation(input.conversationId)).id)); await line; return { accepted: true as const, cursor: snapshot.cursor }; },
    async answer(input: RuntimeAnswerInput, actor: { deviceId: string; canApprove: boolean; starter: RuntimeTurnStarter | null }, text?: string) {
      const current = (await harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => item.id === input.questionId);
      // A retried answer the question already has is accepted again; any other answer to a closed question is refused.
      if (current?.answer !== null && current?.answer !== undefined && JSON.stringify(current.answer) === JSON.stringify(input.answer)) { await line; return { accepted: true as const, cursor: snapshot.cursor }; }
      const decision = await runtime.lifecycle.closeQuestion(input.questionId, actor.starter, async (question, tx, conversationId): Promise<{ closure: QuestionClosure; value: PlanDecision | null }> => {
        if (question.kind === 'takeover') throw new Error('A take-over request is answered on its card: Not now, or Take over and then Resume agent');
        if (question.kind === 'secure-input') throw new Error('A secure-input request is answered on its secure-input page, or declined on its card');
        if (question.kind === 'script-approval') throw new Error('A script is approved, declined or sent back on its approval card');
        if (question.kind === 'mcp-elicitation') throw new Error('An MCP server\'s request is answered on its card (answerAsk), or by the project agent');
        if (question.kind === 'approval' && !actor.canApprove) throw new Error('Human approval capability required');
        // The account approves the card's scripts as the person before it records their answer here.
        if (question.kind === 'lifecycle-approval') {
          const choice = RuntimeLifecycleApprovalAnswerSchema.safeParse(input.answer);
          if (!choice.success) throw new Error('A lifecycle approval answer is project, workspace or not-now');
          if (choice.data !== 'not-now' && !actor.canApprove) throw new Error('Approving lifecycle scripts requires lifecycle control');
        }
        const approval = question.kind === 'approval' ? RuntimeApprovalAnswerSchema.safeParse(input.answer) : null;
        if (approval && !approval.success) throw new Error('An approval answer is { approved, note }');
        // Somebody's answer also replies to the conversation's other open questions.
        if (actor.starter) await closeRepliedQuestions(tx, conversationId, [question.id]);
        const closure = { answer: input.answer, ...(text === undefined ? {} : { text }) };
        if (!approval?.data) return { closure, value: null };
        const settled = await answerPlan(tx, conversationId, input.questionId, approval.data);
        if (settled && approval.data.approved) {
          await options.setWorkspacePhase?.('code');
          const workspace = await tx.doc(WorkspaceDoc);
          workspace.phase = 'code';
        }
        return { closure, value: settled };
      });
      if (decision) await options.recordDecision?.({ ...decision, deviceId: actor.deviceId });
      publish(); await line; return { accepted: true as const, cursor: snapshot.cursor };
    },
    async events(after: number | null): Promise<RuntimeWatchEvent[]> {
      await line;
      return replicaEvents(snapshot, after, replica.events);
    },
    async wake() {
      // Recovery finishes before background indexing drives so heavy paged-SQLite indexing/GC work
      // cannot stall conversation recovery on wake; running indexing in finally preserves the
      // guarantee that a failing recovery step never prevents code_search / history_search from building.
      try {
        await flushCloudRetention();
        await finishPublications();
        // Recovery reads every conversation's lifecycle document, the events delivered to it included. Pi stores a
        // document's kind JSON-encoded.
        const sizes = options.storage.sql.exec<{ conversations: number; lifecycle: number }>(`SELECT (SELECT COUNT(*) FROM conversations) AS conversations, (SELECT COALESCE(SUM(length(r.content)), 0) FROM documents d JOIN document_revisions r ON r.document_id=d.id WHERE d.kind='"gitspace.conversation-lifecycle"' AND d.retired_at IS NULL) AS lifecycle`).one();
        const recovering = marks.stage('conversation recovery', `${sizes.conversations} conversations, lifecycle documents ${megabytes(sizes.lifecycle)}`);
        try { await runtime.lifecycle.recover(); } finally { recovering.end(); }
        harness.resume();
        // Secure-input requests and MCP servers' questions nobody answered in time close as expired; the next one to
        // expire wakes the workspace.
        const expiring = [await expireSecureInputs(harness, runtime.lifecycle, Date.now()), await expireMcpElicitations(harness, runtime.lifecycle, Date.now())].filter(at => at !== null);
        if (expiring.length > 0) await options.schedule(Math.min(...expiring));
        if (messageDecisions) options.waitUntil(messageDecisions.retry(async (conversationId, requestId) => {
          const id = await history.conversation(conversationId).catch(() => undefined);
          return id === undefined ? undefined : await storage.submissionByRequest(id, requestId, BACKGROUND_CONTEXT) ?? undefined;
        }).catch(unrecordedDecisions));
        if (options.statusOwed?.()) { publish(); await line; }
        if (marks.active() || attachments.dispatching() || agents.green > 0 || options.statusOwed?.()) heartbeat();
      }
      finally { await Promise.all([codeSearch.drive(), historySearch.drive()]); }
    },
    publish,
  };
}
