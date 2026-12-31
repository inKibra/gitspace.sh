import type { RuntimeLifecycleApprovalQuestion, RuntimeMcpElicitationQuestion, RuntimeMcpElicitationRequest, RuntimeMcpElicitResult, RuntimeMcpTaskReference, RuntimePlanStep, RuntimeQuestionClosed, RuntimeQuestionTool, RuntimeScriptApprovalQuestion, RuntimeSecureInputQuestion, RuntimeSiteQuestion, RuntimeTakeoverQuestion, RuntimeTodoItem } from '@gitspace/protocol-runtime';
import { defineDoc, type CheckpointInfo } from '@earendil-works/pi-durable';
import type { JsonValue } from '@earendil-works/chord/json';
import type { RuntimeAttachment, RuntimeTurnStarter } from '@gitspace/protocol-runtime';
import type { AskAnswerer } from '@gitspace/blocks';
import type { CommentAnchor, StagedAnswer, StagedComment, TakenAnswer } from '@gitspace/protocol-runtime/comments';
/** A document stores a complete base after 32 deltas, so a load replays at most 32 changes; with no base, a load
 * replays every change the document ever had. Older revisions stay stored either way. */
export function boundedReplay(_value: unknown, _ops: unknown, info: CheckpointInfo): boolean {
  return info.deltasSinceBase >= 31;
}
export const WorkspaceDoc = defineDoc<{ phase: 'plan' | 'code' | 'review' | 'ship'; instructions: string; goal: string }>({ kind: 'gitspace.workspace', version: 1, scope: 'session', initial: () => ({ phase: 'code', instructions: '', goal: '' }), checkpointWhen: boundedReplay });
export const MachinesDoc = defineDoc<{ attachments: RuntimeAttachment[] }>({ kind: 'gitspace.machines', version: 1, scope: 'session', initial: () => ({ attachments: [] }), checkpointWhen: boundedReplay });
export const TodosDoc = defineDoc<{ items: RuntimeTodoItem[] }>({ kind: 'gitspace.todos', version: 1, scope: 'conversation', history: 'rewindable', fork: 'asOf', initial: () => ({ items: [] }), checkpointWhen: boundedReplay });
/** Each reply's newest block correction entry (`block-fixes.ts`), by the reply's entry id: how the transcript reader finds
 * the corrections of the replies it shows without reading past them. */
export const BlockCorrectionsDoc = defineDoc<{ replies: Record<string, number> }>({ kind: 'gitspace.block-corrections', version: 1, scope: 'conversation', history: 'rewindable', fork: 'asOf', initial: () => ({ replies: {} }), checkpointWhen: boundedReplay });
/** The drive media a conversation's messages embed, each address at the version it had when its message was stored
 * (`media-pins.ts`): a person's message by its request id, a reply by its model message's `timestamp`. The only record
 * of those versions: nothing can rebuild it, as the drive keeps no history of which version was current when. */
export const MediaPinsDoc = defineDoc<{ inputs: Record<string, Record<string, string>>; replies: Record<string, Record<string, string>> }>({ kind: 'gitspace.media-pins', version: 1, scope: 'conversation', history: 'rewindable', fork: 'asOf', initial: () => ({ inputs: {}, replies: {} }), checkpointWhen: boundedReplay });
/** A conversation's plan. `text`, `steps`, `status` and `questionId` are its latest proposal's; once that is approved
 * they are the plan in effect, and `revision` counts approvals. While a later proposal waits or after it is rejected,
 * `approved` holds the plan in effect. Records from before plans had steps have no `steps`, `revision` or `approved`. */
export const PlanDoc = defineDoc<{ text: string; status: 'draft' | 'proposed' | 'approved' | 'rejected'; questionId: string | null; steps?: RuntimePlanStep[]; revision?: number; approved?: { text: string; steps: RuntimePlanStep[] } | null }>({ kind: 'gitspace.plan', version: 1, scope: 'conversation', history: 'rewindable', fork: 'asOf', initial: () => ({ text: '', status: 'draft', questionId: null, steps: [], revision: 0, approved: null }), checkpointWhen: boundedReplay });
/** Questions for the user: the agent's required block asks (kind `ask`; older conversations also hold questions from
 * a removed `ask` tool), plan and machine approvals, the project agent's batch of answers (`tool.name`
 * `space_workspace`), ask_takeover cards (`takeover`), the lifecycle approval cards an `environment` run posts
 * (`lifecycle-approval`), ask_secure_input requests (`secure-input`), and requests for input from people's MCP servers
 * (`mcp-elicitation`). No call waits on one past a short window: asking ends the agent's turn, and answering or closing
 * it delivers the conversation's next input (`questions.ts`; an MCP server's, through the call GitSpace continues,
 * `mcp-elicitation.ts`). `answeredBy`: the project agent or the workspace's stack head answered in the person's place,
 * or an MCP client did; absent, a person answered. `closed`: it closed unanswered and takes no answer. `message`: the
 * person's message, by its request id, that answered or closed it. `request`: the request id of the input whose turn
 * asked it, on a block ask posted since it is recorded. */
export type Question = { id: string; conversationId: string; kind: 'ask' | 'approval' | 'takeover' | 'lifecycle-approval' | 'secure-input' | 'mcp-elicitation' | 'script-approval'; prompt: string; choices: string[]; answer: JsonValue | null; askedAt?: string; answeredAt?: string; answeredBy?: AskAnswerer; closed?: RuntimeQuestionClosed; message?: string; tool?: RuntimeQuestionTool; takeover?: RuntimeTakeoverQuestion; lifecycle?: RuntimeLifecycleApprovalQuestion; secureInput?: RuntimeSecureInputQuestion; mcpElicitation?: RuntimeMcpElicitationQuestion; script?: RuntimeScriptApprovalQuestion; site?: RuntimeSiteQuestion; request?: string };
export const QuestionsDoc = defineDoc<{ items: Question[] }>({ kind: 'gitspace.questions', version: 1, scope: 'session', initial: () => ({ items: [] }), checkpointWhen: boundedReplay });
/** A stored answer a continued MCP call gives a server's request again: the request (and, task-scoped, its input key)
 * and what the server receives. */
export type McpReplay = { request: RuntimeMcpElicitationRequest; inputId: string | null; result: RuntimeMcpElicitResult };
/** An `mcp-elicitation` question's state: `live` while the call that asked waits on it (MCP_ELICITATION_WINDOW_MS), then
 * `paused` (its call, `call`, continues once it is answered). `result`: the answer, until the call takes it, and
 * `starter` who gave it (null: nobody, it expired). */
export type McpAsked = { state: 'live' | 'paused'; call: string | null; inputId: string | null; result?: RuntimeMcpElicitResult; starter?: RuntimeTurnStarter | null };
/**
 * A cloud MCP call that went on without a person (`mcp-elicitation.ts`), by id: the conversation and the agent's call
 * (`callId`) it came from, when it paused (`at`), the event its result is delivered under, the connection and tool, the
 * arguments it is called again with, the server's task it follows (`task`), the questions it waits for (`waits`), the
 * answers it replays, values of secret-looking answers redacted from what the agent hears (`secrets`), and `result`
 * (the text delivered next). `delivered` keeps only what run tracking reads (`runOf`). `starter`: who gave the latest
 * answer it goes on with (null: nobody); the host decides by it whose connections the call uses and whose turn follows.
 */
export type McpCall = { conversationId: string; callId: string; at: string; event: string; connectionId: string; connection: string; tool: string; args: JsonValue; task: RuntimeMcpTaskReference | null; waits: string[]; replay: McpReplay[]; secrets: string[]; state: 'waiting' | 'continuing' | 'delivered'; result?: string; starter?: RuntimeTurnStarter | null };
/** Never shown: answers (secret-looking ones too) and arguments stay here, not in the questions. */
export const McpElicitationsDoc = defineDoc<{ asked: Record<string, McpAsked>; calls: Record<string, McpCall> }>({ kind: 'gitspace.mcp-elicitations', version: 1, scope: 'session', initial: () => ({ asked: {}, calls: {} }), checkpointWhen: boundedReplay });
/** The newest entry followed up (`followStoredEntries`): its replies' required block asks, and those of every entry
 * before it, are posted as questions; session-wide, null until the workspace's first open sets it to its newest entry.
 * `replied`: by conversation, the newest entry it held when the person last wrote to it (`closeRepliedQuestions`); a
 * block ask in a reply up to that entry was replied to before its question was posted, so it is posted closed. */
export const BlockAsksDoc = defineDoc<{ through: number | null; replied?: Record<string, number> }>({ kind: 'gitspace.block-asks', version: 1, scope: 'session', initial: () => ({ through: null }), checkpointWhen: boundedReplay });
/** What people staged for their next message, oldest first (comments.ts): comments, and answers to open questions (one
 * per question); `taken`: answers that left it because the agent replaced or withdrew their question. Documents from
 * before staged answers have no `answers`, from before cards could be replaced no `taken`. */
export const StagedCommentsDoc = defineDoc<{ items: StagedComment[]; answers?: StagedAnswer[]; taken?: TakenAnswer[] }>({ kind: 'gitspace.staged-comments', version: 1, scope: 'session', initial: () => ({ items: [], answers: [] }), checkpointWhen: boundedReplay });
/**
 * The comment lookup, derived from the transcript and written only by `followStoredEntries` (and cleared by
 * `rebuildCommentLookup`): each sent comment's anchor and the person's message row carrying it, and each agent message
 * row with Reply blocks and the comments they answer.
 * `through`: the newest entry followed up; null until the workspace's first open sets it, and after a rebuild clears
 * the lookup until the follow-up that reads every entry. `revision` moves when a comment or a reply joins.
 */
export const CommentLookupDoc = defineDoc<{ through: number | null; revision: number; comments: Record<string, { conversationId: string; message: string; anchor: CommentAnchor }>; replies: Record<string, string[]> }>({ kind: 'gitspace.comment-lookup', version: 1, scope: 'session', initial: () => ({ through: null, revision: 0, comments: {}, replies: {} }), checkpointWhen: boundedReplay });
export const EnvironmentDoc = defineDoc<{ profile: string | null; runs: JsonValue[] }>({ kind: 'gitspace.environment', version: 1, scope: 'session', initial: () => ({ profile: null, runs: [] }), checkpointWhen: boundedReplay });
export const JobsDoc = defineDoc<{ jobs: JsonValue[]; processes: JsonValue[] }>({ kind: 'gitspace.jobs', version: 1, scope: 'session', initial: () => ({ jobs: [], processes: [] }), checkpointWhen: boundedReplay });
export const InferencePinsDoc = defineDoc<{ profileId: string | null; pins: Record<string, JsonValue> }>({ kind: 'gitspace.inference', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ profileId: null, pins: {} }), checkpointWhen: boundedReplay });
/** Automation runs' instructions to this workspace, by request id: each is submitted once and can be withdrawn until it is placed. */
export const AutomationRequestsDoc = defineDoc<{ withdrawnRequests?: string[]; requests: Record<string, { conversationId: string; text: string; withdrawn?: boolean }> }>({ kind: 'gitspace.automation-requests', version: 1, scope: 'session', initial: () => ({ requests: {} }), checkpointWhen: boundedReplay });
