import { RuntimeExecutionObservationSchema } from './scheduling.js';
import { z } from 'zod';
import { RuntimeBrowserAuthorizationSchema } from './browser.js';
import { GitLfsRestoredSchema } from '@gitspace/protocol-workspace';
import { RuntimeGitCheckpointSchema } from './git-checkpoint.js';
import { RuntimeTakeoverQuestionSchema } from './browser-takeover.js';
import { RuntimeSecureInputQuestionSchema } from './secure-input.js';
import { RuntimeMcpHandoffSchema, RuntimeMcpElicitationQuestionSchema } from './mcp-elicitation.js';
import { RuntimeLifecycleApprovalQuestionSchema } from './lifecycle-approval.js';
import { askAnswererSchema } from '@gitspace/blocks';

export const RuntimeProjectIdSchema = z.string().min(1).brand<'ProjectId'>();
export const RuntimeWorkspaceIdSchema = z.string().min(1).brand<'WorkspaceId'>();
export const RuntimeMachineIdSchema = z.string().min(1).brand<'MachineId'>();
export const RuntimeJsonSchema = z.json();
const identity = { projectId: RuntimeProjectIdSchema, workspaceId: RuntimeWorkspaceIdSchema };
export const RuntimeIdentitySchema = z.object(identity);
/** Who gave a message or an answer that starts a turn: a person or a bot by their principal, `via` the MCP client they
 * used, and the device they sent it from. `askedAt`: when the question they answered was asked. The turn has their rights
 * while they hold the workspace; else it goes on as whoever's turn asked. */
export const RuntimeTurnStarterSchema = z.object({ principalId: z.string().min(1), via: z.string().nullable(), deviceId: z.string().nullable(), bot: z.boolean().optional(), askedAt: z.string().optional() });
export type RuntimeTurnStarter = z.infer<typeof RuntimeTurnStarterSchema>;
export const RuntimeContentSchema = z.discriminatedUnion('type', [z.object({ type: z.literal('text'), text: z.string() }), z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() })]);
/** A personal Git identity (`settings.git`) a commit names; `<`, `>` and line breaks would break its ident line or trailer. */
export const RuntimeGitIdentitySchema = z.strictObject({ name: z.string().regex(/^[^<>\r\n\0]{1,160}$/u), email: z.string().regex(/^[^<>\s\0]{1,254}$/u) });
/** A person a turn's commits credit; `git` is null for a co-author with no complete personal Git identity. A starter
 * without one gets their GitSpace identity (`<handle or id>@users.<account host>`) from a current cloud, so only an
 * older cloud sends a starter's as null. */
export const RuntimeTurnPersonSchema = z.strictObject({ principalId: z.string().min(1), git: RuntimeGitIdentitySchema.nullable() });
export type RuntimeTurnPerson = z.infer<typeof RuntimeTurnPersonSchema>;
/** How a dispatch's command reaches GitHub (TEAMS-DESIGN §11). `person`: the machine asks the account for a token by the
 * dispatch's attempt; the account answers with its turn's person's App user token, else their fine-grained token, else
 * the App's installation token, the team's, which is also the answer for a turn no person started. Only a mode: tokens
 * are never in a dispatch, which the workspace keeps. */
export const RuntimeDispatchGitHubSchema = z.strictObject({ mode: z.literal('person') });
/** The most cleared shells a person keeps open in one workspace, and so in one dispatch's `shells`. */
export const RUNTIME_DISPATCH_SHELLS_MAX = 32;
/** `principal`: the person who started the dispatch's turn, the author of the commits it makes; `coAuthors`: the other
 * people who prompted that turn (TEAMS-DESIGN §9). Both are absent for a turn no person started, from a cloud older
 * than them, and to a machine that does not report `commit-attribution`; its commits keep the checkout's identity.
 * `github`: on every command sent to a machine that reports `person-github`; without it a command uses its checkout's
 * credential helper. `shells`: the ids of the cleared shells its turn's person has open in
 * the workspace (TEAMS-DESIGN §12), sent only to a machine that reports `secret-shell`; the machine asks the account for
 * their values by the dispatch's attempt (`runtime.dispatch.secrets`). Only ids: values are never in a dispatch, which
 * the workspace keeps. */
export const RuntimeToolDispatchSchema = z.object({ version: z.literal(1), ...identity, machineId: RuntimeMachineIdSchema, attachmentId: z.string().min(1), generation: z.number().int().nonnegative(), conversationId: z.string().min(1), conversationKind: z.enum(['main', 'subagent']), taskId: z.string().min(1), requestId: z.string().min(1), attemptId: z.string().min(1), parentAttemptId: z.string().min(1).optional(), browserAuthorization: RuntimeBrowserAuthorizationSchema.optional(), snapshot: RuntimeGitCheckpointSchema.optional(), principal: RuntimeTurnPersonSchema.optional(), coAuthors: z.array(RuntimeTurnPersonSchema).max(64).optional(), github: RuntimeDispatchGitHubSchema.optional(), shells: z.array(z.string().min(1)).min(1).max(RUNTIME_DISPATCH_SHELLS_MAX).optional(), tool: z.string().min(1), args: RuntimeJsonSchema, deadlineAt: z.iso.datetime(), replay: z.enum(['safe', 'unsafe']) }).strict();
export const RuntimeBrowserExecutionSchema = z.strictObject({ pairingId: z.string().uuid(), name: z.string().min(1).max(128) });
export type RuntimeBrowserExecution = z.infer<typeof RuntimeBrowserExecutionSchema>;
const result = { requestId: z.string().min(1), attemptId: z.string().min(1), content: z.array(RuntimeContentSchema), browser: RuntimeBrowserExecutionSchema.optional() };
/** `mcpTask`: a cloud MCP call ended while the server's task runs on; the host handed it off and follows it
 * (`mcp-elicitation.ts`). */
export const RuntimeToolResultSchema = z.discriminatedUnion('status', [z.object({ ...result, status: z.literal('completed'), mcpTask: RuntimeMcpHandoffSchema.optional() }), z.object({ ...result, status: z.literal('failed'), error: z.object({ code: z.string(), message: z.string() }) }), z.object({ ...result, status: z.literal('interrupted') })]);
/** The end of what an agent reads of a call that may have happened. */
export const CHECK_BEFORE_REPEATING = 'The call may have happened. Check whether it did before you make it again.';
/** What an agent reads of a call whose machine lost its result (`interrupted`), said by the workspace or by the machine.
 * `why`: a clause without its full stop. */
export function callMayHaveHappened(why: string): string {
  return `${why}, so its result is lost. ${CHECK_BEFORE_REPEATING}`;
}
/** A process control's failure code when the process's machine has no attachment left in its workspace: the control
 * cannot reach the process, which may still run there. */
export const PROCESS_MACHINE_DETACHED = 'machine_detached';
/** A process control's failure code when the workspace no longer holds the start it controls the process through (the
 * start's dispatch is gone or names another process): no control can reach the process again. */
export const PROCESS_CONTROL_UNADMITTED = 'process_control_unadmitted';
export const RuntimeCheckoutSchema = z.object({ kind: z.literal('shared'), branch: z.string().min(1) });
/** At most this many kept, waiting or uncommitted large files are named in a report; `more` counts the rest. */
export const KEPT_FILES_MAX = 50;
/** Ignored files and folders a machine moved aside because the cloud's version has something else at their paths, still
 * on its disk: the workspace path each had, and the one it has now. They stay on that machine; nothing sends them. */
export const RuntimeKeptFilesSchema = z.object({ files: z.array(z.object({ path: z.string().min(1), kept: z.string().min(1) })).max(KEPT_FILES_MAX), more: z.number().int().nonnegative() });
export type RuntimeKeptFiles = z.infer<typeof RuntimeKeptFilesSchema>;
/** Files and folders (ending in `/`) a machine ignored until a version of the workspace made elsewhere stopped ignoring
 * them, by workspace path. The machine has not sent them. `git add -f` of one there sends it; ignoring it there again
 * ends the wait. `named`: the workspace's `.gitignore` names it (`!name`), so a `git add` of everything there takes it. */
export const RuntimeWaitingFilesSchema = z.object({ files: z.array(z.object({ path: z.string().min(1), named: z.boolean() })).max(KEPT_FILES_MAX), more: z.number().int().nonnegative() });
export type RuntimeWaitingFiles = z.infer<typeof RuntimeWaitingFilesSchema>;
/** What a workspace's home folder on a machine starts with, where the project has a home there (`project-home.ts` in
 * `protocol`): `copying`; `copied` from the one made at `madeAt`; or `empty`, because the copy wasn't ready in time
 * (`slow`), the disk had no room (`disk`) or it `failed`. */
export const RuntimeWorkspaceHomeSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('copying') }),
  z.object({ state: z.literal('copied'), madeAt: z.iso.datetime() }),
  z.object({ state: z.literal('empty'), why: z.enum(['slow', 'disk', 'failed']) }),
]);
export type RuntimeWorkspaceHome = z.infer<typeof RuntimeWorkspaceHomeSchema>;
/** Large files (Git LFS) made or changed on a machine that no commit holds, by workspace path. They leave it once they
 * are committed: until then everybody else has there what was last committed, or nothing. */
export const RuntimeOnlyHereFilesSchema = z.object({
  files: z.array(z.string().min(1)).max(KEPT_FILES_MAX), more: z.number().int().nonnegative(),
  /** The workspace's folder there, from `~` when it is in the home folder. Absent from a machine that does not say. */
  folder: z.string().min(1).max(4096).optional(),
});
export type RuntimeOnlyHereFiles = z.infer<typeof RuntimeOnlyHereFilesSchema>;
export const RuntimeCacheObservationSchema = z.object({
  state: z.enum(['setup', 'live']),
  platform: z.string().nullable(),
  lastSyncAt: z.iso.datetime().nullable(),
  setup: z.array(z.object({ phase: z.enum(['machine/prepare', 'checks', 'workspace/materialize']), state: z.enum(['pending', 'waiting-for-approval', 'running', 'succeeded', 'failed']), runId: z.string().nullable(), error: z.string().max(2000).nullable().default(null) })),
  /** Local changes the machine has not sent yet; `null` until the machine reports it. */
  unsent: z.number().int().nonnegative().nullable().default(null),
  syncProblem: z.string().max(2000).nullable().default(null),
  /** Absent when it keeps none, and from a machine that applies no version over an ignored file. */
  kept: RuntimeKeptFilesSchema.optional(),
  /** Absent when none waits, and from a machine that sends such files. */
  waiting: RuntimeWaitingFilesSchema.optional(),
  /** Absent where the project has no home on the machine. */
  home: RuntimeWorkspaceHomeSchema.optional(),
  /** Absent when there are none, and from a machine that does not say. */
  onlyHere: RuntimeOnlyHereFilesSchema.optional(),
});
export type RuntimeCacheObservation = z.infer<typeof RuntimeCacheObservationSchema>;
/** The last failure of a machine-side operation, recorded on the attachment it affected. `publish`: the machine's changes
 * do not reach the cloud; `sync`: the cloud's do not reach the machine (a machine that sends no `since` also says `sync`
 * for the first). `at`: the last time it failed; `since`: the first, with no success between. */
export const RuntimeAttachmentFailureSchema = z.object({ operation: z.enum(['setup', 'materialize', 'sync', 'publish']), message: z.string().max(2000), at: z.iso.datetime(), since: z.iso.datetime().optional() });
export type RuntimeAttachmentFailure = z.infer<typeof RuntimeAttachmentFailureSchema>;
export const RuntimeAttachmentSchema = z.object({ ...identity, attachmentId: z.string().min(1), machineId: RuntimeMachineIdSchema, generation: z.number().int().nonnegative(), checkout: RuntimeCheckoutSchema, state: z.enum(['attaching', 'ready', 'detached']), capabilities: z.array(z.string()), updatedAt: z.iso.datetime(), /** The machine holds a live relay connection; relay presence, never a report, sets it. */ online: z.boolean().default(false), failure: RuntimeAttachmentFailureSchema.nullable().default(null), cache: RuntimeCacheObservationSchema.optional(), executionObservation: RuntimeExecutionObservationSchema.optional(), lfsRestored: z.array(GitLfsRestoredSchema).optional() });
/** Each machine's newest attachment among `attachments` that has large files no commit holds, as it last reported them.
 * One that is detached still has them: they stay in its folder. */
export function filesLeftOnMachines(attachments: readonly RuntimeAttachment[]): Array<{ attachment: RuntimeAttachment; left: RuntimeOnlyHereFiles }> {
  const newest = new Map<string, RuntimeAttachment>();
  for (const item of attachments) if ((newest.get(item.machineId)?.generation ?? -1) < item.generation) newest.set(item.machineId, item);
  return [...newest.values()].flatMap(attachment => attachment.cache?.onlyHere ? [{ attachment, left: attachment.cache.onlyHere }] : []);
}
/** Which large files stay on the machine `label` because no commit holds them, and in which folder, as people read it. */
export function filesLeftText(left: RuntimeOnlyHereFiles, label: string): string {
  const more = Math.max(0, left.files.length - 3) + left.more, one = left.files.length + left.more === 1;
  return `${left.files.slice(0, 3).join(', ')}${more ? ` and ${more} more` : ''} ${one ? 'is' : 'are'} in no commit and ${one ? 'stays' : 'stay'} on ${label}${left.folder ? `, in ${left.folder}` : ''}.`;
}
export const RuntimeMessageSchema = z.object({ id: z.string(), role: z.enum(['user', 'assistant', 'tool', 'system']), content: z.array(RuntimeContentSchema), createdAt: z.iso.datetime() });
/** `retry`: the model request failed and is tried again `at` (pi's durable backoff); `error` says why it failed.
 * `streamed`: characters of the reply the model is writing now, so a client reloads the transcript as it grows. */
export const RuntimeConversationSchema = z.object({ id: z.string(), parentId: z.string().nullable(), title: z.string(), status: z.enum(['idle', 'running', 'waiting', 'failed']), error: z.string().optional(), retry: z.object({ at: z.iso.datetime(), error: z.string() }).optional(), streamed: z.number().int().nonnegative().optional(), messages: z.array(RuntimeMessageSchema) });
export const RuntimeTaskSchema = z.object({ id: z.string(), kind: z.string(), conversationId: z.string().nullable(), parentId: z.string().nullable(), background: z.boolean(), state: z.enum(['pending', 'running', 'waiting', 'completed', 'failed', 'interrupted']), machineId: RuntimeMachineIdSchema.nullable(), result: RuntimeJsonSchema.nullable() });
/** A machine-attach approval names the machine it attaches, and the project agent's batch of answers names
 * `space_workspace`; a `takeover` question is an ask_takeover card; a `lifecycle-approval` question is the card an
 * agent's `environment` run posts; a `secure-input` question is an ask_secure_input request (`secureInput`); an
 * `mcp-elicitation` question is a request for input from a person's MCP server (`mcpElicitation`); a
 * `script-approval` question is an approved-script version a `script submit` call left waiting (`script`). */
export const RuntimeQuestionToolSchema = z.object({ name: z.string(), args: RuntimeJsonSchema });
export type RuntimeQuestionTool = z.infer<typeof RuntimeQuestionToolSchema>;
/** Why a question closed without an answer: the person dismissed it, a person stopped or reset its conversation, it
 * was left open by a call that no longer waits (`expired`), or the person wrote to its conversation instead of
 * answering it (`replied`). A closed question cannot be answered. One its own agent closed is `expired` too, the reason
 * releases and open tabs from before agents could also read: `replacedBy` names the newer question asked in its place,
 * `withdrawn` says that none was (`questionClosedAs`). */
export const RuntimeQuestionClosedSchema = z.object({ reason: z.enum(['dismissed', 'stopped', 'expired', 'replied']), at: z.iso.datetime(), replacedBy: z.string().min(1).optional(), withdrawn: z.literal(true).optional() });
export type RuntimeQuestionClosed = z.infer<typeof RuntimeQuestionClosedSchema>;
/** How a question closed, those its agent replaced or withdrew told apart. */
export type QuestionClosedAs = RuntimeQuestionClosed['reason'] | 'replaced' | 'withdrawn';
export function questionClosedAs(closed: RuntimeQuestionClosed): QuestionClosedAs {
  return closed.replacedBy !== undefined ? 'replaced' : closed.withdrawn ? 'withdrawn' : closed.reason;
}
/** The approved-script version a `script-approval` question waits on. It is decided on the version's approval card by
 * someone its scope lets approve, never by an answer in the chat. */
export const RuntimeScriptApprovalQuestionSchema = z.object({ scriptId: z.string().min(1), n: z.number().int().positive(), name: z.string() });
export type RuntimeScriptApprovalQuestion = z.infer<typeof RuntimeScriptApprovalQuestionSchema>;
/** The id of the question version `n` of script `scriptId` waits under: one per version, so a version resubmitted
 * while pending keeps its question. */
export function scriptQuestionId(scriptId: string, n: number): string {
  return `script:${scriptId}@${n}`;
}
/** A question for the person. Asking it ends the asking agent's turn; its answer, or its dismissal, is that
 * conversation's next input. `askedAt` is absent on questions asked before it was recorded; `answeredAt` on ones
 * answered before it was. `answeredBy`: the project agent or the workspace's stack head answered in the person's place. */
export const RuntimeQuestionSchema = z.object({ id: z.string(), conversationId: z.string(), kind: z.enum(['ask', 'approval', 'takeover', 'lifecycle-approval', 'secure-input', 'mcp-elicitation', 'script-approval']), prompt: z.string(), choices: z.array(z.string()), answer: RuntimeJsonSchema.nullable(), askedAt: z.iso.datetime().optional(), answeredAt: z.iso.datetime().optional(), answeredBy: askAnswererSchema.optional(), closed: RuntimeQuestionClosedSchema.optional(), tool: RuntimeQuestionToolSchema.optional(), takeover: RuntimeTakeoverQuestionSchema.optional(), lifecycle: RuntimeLifecycleApprovalQuestionSchema.optional(), secureInput: RuntimeSecureInputQuestionSchema.optional(), mcpElicitation: RuntimeMcpElicitationQuestionSchema.optional(), script: RuntimeScriptApprovalQuestionSchema.optional() });
export type RuntimeQuestion = z.infer<typeof RuntimeQuestionSchema>;
/** `open` until answered or closed; only an open question waits on a person, and only an open one takes an answer. */
export function questionState(question: Pick<RuntimeQuestion, 'answer' | 'closed'>): 'open' | 'answered' | 'closed' {
  return question.answer !== null ? 'answered' : question.closed ? 'closed' : 'open';
}
const AskAnswerPartSchema = z.object({ selectedOptions: z.array(z.unknown()).optional(), customInput: z.unknown() });
/**
 * A plain question's answer as its chosen choices and written text, one entry per question it asks (GitSpace asks one):
 * a person answers with free text or the chosen choices; a session-control answer is a list of
 * `{ selectedOptions, customInput }`.
 */
export function askAnswerParts(answer: unknown): { selectedOptions: string[]; customInput: string | null }[] {
  if (typeof answer === 'string') return [{ selectedOptions: [], customInput: answer }];
  if (!Array.isArray(answer)) return [];
  const chosen = answer.filter(item => typeof item === 'string');
  if (chosen.length === answer.length) return [{ selectedOptions: chosen, customInput: null }];
  return answer.flatMap(item => {
    const parsed = AskAnswerPartSchema.safeParse(item);
    return parsed.success ? [{ selectedOptions: parsed.data.selectedOptions?.filter(option => typeof option === 'string') ?? [], customInput: typeof parsed.data.customInput === 'string' ? parsed.data.customInput : null }] : [];
  });
}
export const RuntimeSnapshotSchema = z.object({ version: z.literal(1), ...identity, cursor: z.number().int().nonnegative(), conversations: z.array(RuntimeConversationSchema), tasks: z.array(RuntimeTaskSchema), attachments: z.array(RuntimeAttachmentSchema), questions: z.array(RuntimeQuestionSchema), documents: z.record(z.string(), RuntimeJsonSchema) });
export const RuntimeSnapshotInputSchema = RuntimeIdentitySchema;
/** `whenBusy` while a turn runs: `followUp` (the default) waits for it to end; `steer` joins it at its next tool boundary. */
export const RuntimeSubmitInputSchema = z.object({ ...identity, conversationId: z.string().optional(), requestId: z.string().min(1), text: z.string().min(1), whenBusy: z.enum(['steer', 'followUp']).optional(), draftRevision: z.number().int().nonnegative().optional(), draftText: z.string().optional() });
export const RuntimeCancelInputSchema = z.object({ ...identity, conversationId: z.string() });
export const RuntimeAnswerInputSchema = z.object({ ...identity, questionId: z.string(), answer: RuntimeJsonSchema });
/** The answer to an `approval` question (a proposed plan, a machine-attach request): the decision, and what the person
 * added to it or why they rejected it. */
export const RuntimeApprovalAnswerSchema = z.strictObject({ approved: z.boolean(), note: z.string().min(1).nullable() });
const RuntimeWorkStatusSchema = z.enum(['pending', 'active', 'completed']);
/** A step of a conversation's plan. Its `status` changes only through a todo item that names it (`planStep`). */
export const RuntimePlanStepSchema = z.object({
  id: z.string().trim().min(1).max(64).describe('The step\'s id, unique in the plan, at most 64 characters; a revised plan keeps completed steps by id.'), title: z.string().trim().min(1).max(512).describe('What the step does, in one line.'), detail: z.string().max(32_768).describe('How, in Markdown; a gitspace-ui, svg or mermaid block in it must be valid.'),
  where: z.array(z.string().min(1).max(1024)).max(64).describe('Files or areas the step touches.'), requirementIds: z.array(z.string().min(1).max(128)).max(64).describe('Goal requirements the step advances.'), status: RuntimeWorkStatusSchema.describe('pending, active or completed; set by a todo item naming the step.'),
});
export type RuntimePlanStep = z.infer<typeof RuntimePlanStepSchema>;
/** `propose_plan`: `prompt` is the plan's Markdown summary on the approval card; `steps` become the plan once approved. */
export const RuntimeProposePlanArgumentsSchema = z.object({
  prompt: z.string().describe('The plan\'s summary in Markdown, shown on the approval card.'), choices: z.array(z.string()).describe('The card\'s buttons, such as Approve and Reject.'),
  steps: z.array(RuntimePlanStepSchema.omit({ status: true }).extend({ where: RuntimePlanStepSchema.shape.where.default([]), requirementIds: RuntimePlanStepSchema.shape.requirementIds.default([]) })).min(1).max(64)
    .superRefine((steps, issues) => {
      const seen = new Set<string>();
      for (const [index, step] of steps.entries()) {
        if (seen.has(step.id)) issues.addIssue({ code: 'custom', path: [index, 'id'], message: `Step id ${step.id} is used by an earlier step` });
        seen.add(step.id);
      }
    }).describe('The plan\'s steps, at most 64; once approved they load into the todo list.'),
});
/** One item of a conversation's todo list; `planStep` names the plan step the item's status sets. */
export const RuntimeTodoItemSchema = z.object({ id: z.string().describe('The item\'s id, unique in the list.'), text: z.string().describe('What to do.'), status: RuntimeWorkStatusSchema.describe('pending, active or completed.'), planStep: z.string().min(1).optional().describe('The approved plan step this item tracks: its status becomes the step\'s.') });
export type RuntimeTodoItem = z.infer<typeof RuntimeTodoItemSchema>;
/** `todo`: `items` replaces the list; `from: 'plan'` loads the approved plan's steps. */
export const RuntimeTodoArgumentsSchema = z.union([z.strictObject({ items: z.array(RuntimeTodoItemSchema).describe('The whole new list; it replaces the old one.') }), z.strictObject({ from: z.literal('plan').describe('Load the approved plan\'s steps as the list.') })]);
export const RuntimeWatchInputSchema = z.object({ ...identity, after: z.number().int().nonnegative().nullable() });
const segment = z.union([z.string().refine(value => !['__proto__', 'prototype', 'constructor'].includes(value)), z.number().int().nonnegative()]);
const path = z.array(segment);
const nonemptyPath = z.tuple([segment]).rest(segment);
export const RuntimeDeltaOpSchema = z.union([z.tuple([z.literal('r'), RuntimeJsonSchema]), z.tuple([z.literal('s'), nonemptyPath, RuntimeJsonSchema]), z.tuple([z.literal('d'), nonemptyPath]), z.tuple([z.literal('a'), nonemptyPath, z.string()]), z.tuple([z.literal('t'), nonemptyPath, z.number().int().nonnegative()]), z.tuple([z.literal('p'), path, z.number().int().nonnegative(), z.number().int().nonnegative(), z.array(RuntimeJsonSchema)]), z.tuple([z.literal('m'), path, z.array(z.number().int().nonnegative())])]);
export const RuntimeWatchEventSchema = z.discriminatedUnion('type', [z.object({ type: z.literal('snapshot'), snapshot: RuntimeSnapshotSchema }), z.object({ type: z.literal('reset'), snapshot: RuntimeSnapshotSchema, reason: z.enum(['cursor-expired', 'cursor-ahead']) }), z.object({ type: z.literal('delta'), baseCursor: z.number().int().nonnegative(), cursor: z.number().int().positive(), ops: z.array(RuntimeDeltaOpSchema) })]);
/** Most deltas one `runtime.watch` read returns; a reader further behind receives a reset instead. */
export const RUNTIME_WATCH_EVENT_LIMIT = 256;
/** The events newer than a reader's cursor: a snapshot, a reset, or the contiguous deltas after it, oldest first. */
export const RuntimeWatchEventsSchema = z.array(RuntimeWatchEventSchema).max(RUNTIME_WATCH_EVENT_LIMIT);
export const RuntimeActionResultSchema = z.object({ accepted: z.literal(true), cursor: z.number().int().nonnegative(), conversationId: z.string().optional() });
export const RuntimeAttachInputSchema = z.object({ ...identity, machineId: RuntimeMachineIdSchema, generation: z.number().int().nonnegative(), checkout: RuntimeCheckoutSchema, capabilities: z.array(z.string()) });
export const RuntimeAttachResultSchema = z.object({ attachment: RuntimeAttachmentSchema, executionSecret: z.string().min(1) });
export type RuntimeToolDispatch = z.infer<typeof RuntimeToolDispatchSchema>;
export type RuntimeToolResult = z.infer<typeof RuntimeToolResultSchema>;
export type RuntimeAttachment = z.infer<typeof RuntimeAttachmentSchema>;
export type RuntimeSnapshot = z.infer<typeof RuntimeSnapshotSchema>;
export type RuntimeWatchEvent = z.infer<typeof RuntimeWatchEventSchema>;
export type RuntimeSubmitInput = z.infer<typeof RuntimeSubmitInputSchema>;
export type RuntimeCancelInput = z.infer<typeof RuntimeCancelInputSchema>;
export type RuntimeAnswerInput = z.infer<typeof RuntimeAnswerInputSchema>;
export type RuntimeApprovalAnswer = z.infer<typeof RuntimeApprovalAnswerSchema>;
export type RuntimeWatchInput = z.infer<typeof RuntimeWatchInputSchema>;
export type RuntimeAttachInput = z.infer<typeof RuntimeAttachInputSchema>;
