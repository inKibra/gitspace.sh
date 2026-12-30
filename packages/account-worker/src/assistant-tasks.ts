// Tasks from the GitSpace assistant (map §4e, A9, Q13, Q14): a prompt it sent a workspace for the asker runs as an
// ordinary run of that workspace's main conversation, under the request id `assistant:<threadId>:<nonce>`. The workspace
// watches its turn (`automation-turns.ts`) and reports its end, or its stop to ask a person, to the thread's object
// (`AssistantThreadDO.runTurnChanged`); nothing polls. The answer said that it was sent (`slack-answers.ts`); the thread
// posts how it ended, once: in a DM a message, elsewhere one only the asker sees, with Share. A run that waits on a person
// gets the link where they answer (the secure-input page for a secret, else the question's card in the workspace); Slack
// never asks for a value. Over MCP a suggested prompt carries the same request id, so the client's own call is an MCP Task
// following that run.
import { parse } from 'devalue';
import { z } from 'zod';
import { RuntimeRunSchema, type RuntimeRun } from '@gitspace/protocol-runtime/session-controls';
import { runWait } from '@gitspace/protocol-runtime/run-wait';
import { accountObject } from './account-objects.js';
import { runAssistantCalls, type AssistantCall } from './assistant-caller.js';
import type { AssistantTaskActor } from './assistant-thread.js';
import { ASSISTANT_REQUEST_PREFIX } from './automation-turns.js';
import { escaped } from './slack-app.js';
import { slackAnswerBlocks } from './slack-actions.js';

/** A prompt the assistant sent a workspace for the asker. */
export interface AssistantTask { requestId: string; projectId: string; workspaceId: string }
/** Where a task posts: the asker's Slack thread. */
export interface AssistantTaskPlace { teamId: string; channelId: string; threadTs: string; principalId: string; slackUserId: string }
/** How a task's turn ended, and its run where it can be read. */
export interface AssistantTaskEnd { outcome: 'finished' | 'failed' | 'withdrawn' | 'asked'; run: RuntimeRun | null }

/** Characters of the agent's reply an outcome quotes. */
const REPLY_CHARACTERS = 1_500;

/** The procedures that send a workspace a prompt. */
export const PROMPT_PATHS = ['runtime.session', 'runtime.submit'] as const;
const mainConversation = { projectId: z.string(), workspaceId: z.string(), conversationId: z.undefined().optional() };
const SessionPromptSchema = z.looseObject({ ...mainConversation, command: z.looseObject({ type: z.literal('prompt'), requestId: z.string().optional() }) });
const SubmitPromptSchema = z.looseObject({ ...mainConversation, requestId: z.string().optional() });

/** `call` when it prompts a workspace's main conversation (no `conversationId`; the assistant's tools refuse any other), the
 * one whose turns are reported: where it goes, and the same call under another request id. Null for any other call. */
export function assistantPrompt(call: AssistantCall): { projectId: string; workspaceId: string; requestId: string | undefined; as(requestId: string): AssistantCall } | null {
  if (call.path === 'runtime.session') {
    const { data } = SessionPromptSchema.safeParse(call.input);
    return data ? { projectId: data.projectId, workspaceId: data.workspaceId, requestId: data.command.requestId, as: (requestId) => ({ path: call.path, input: { ...data, command: { ...data.command, requestId } } }) } : null;
  }
  const data = call.path === 'runtime.submit' ? SubmitPromptSchema.safeParse(call.input).data : undefined;
  return data ? { projectId: data.projectId, workspaceId: data.workspaceId, requestId: data.requestId, as: (requestId) => ({ path: call.path, input: { ...data, requestId } }) } : null;
}

const AnsweredSchema = z.object({ status: z.literal('ok'), value: z.object({ run: RuntimeRunSchema }) });

/** The request id of the prompt that change `nonce` of the thread `threadId` sends. */
export function assistantTaskRequestId(threadId: string, nonce: string): string {
  return `${ASSISTANT_REQUEST_PREFIX}${threadId}:${nonce}`;
}

/** `task`'s run as `actor` reads it (`runtime.session` command `run`); null when it cannot be read. */
export async function readAssistantTaskRun(env: Env, actor: AssistantTaskActor, task: AssistantTask): Promise<RuntimeRun | null> {
  const outcome = await runAssistantCalls(env, actor, [{ path: 'runtime.session', input: { projectId: task.projectId, workspaceId: task.workspaceId, command: { type: 'run', requestId: task.requestId } } }]);
  if (outcome.status !== 'answered' || outcome.response.headers.get('content-type')?.startsWith('application/json')) return null;
  const answered = AnsweredSchema.safeParse(parse(await outcome.response.text()));
  return answered.success && answered.data.value.run.state !== 'missing' ? answered.data.value.run : null;
}

/** The page of a task's workspace, opening question `question` when given. */
export function workspacePage(env: Env, task: Pick<AssistantTask, 'projectId' | 'workspaceId'>, question?: string): string {
  const page = new URL('/', env.ACCOUNT_URL);
  page.search = new URLSearchParams({ project: task.projectId, workspace: task.workspaceId, ...(question === undefined ? {} : { question }) }).toString();
  return page.href;
}

/** How `task` ended, in Slack mrkdwn. */
export function assistantTaskText(env: Env, task: AssistantTask, { outcome, run }: AssistantTaskEnd): string {
  const open = `<${workspacePage(env, task)}|Open the workspace>`;
  switch (outcome) {
    case 'finished': {
      const reply = run?.text?.trim();
      if (!reply) return `The agent finished. ${open} to read its reply.`;
      const cut = reply.length > REPLY_CHARACTERS ? `${reply.slice(0, REPLY_CHARACTERS)}…` : reply;
      return `The agent finished:\n${escaped(cut).split('\n').map((line) => `> ${line}`).join('\n')}\n${open}.`;
    }
    case 'failed': return `The agent's turn failed: ${escaped(run?.text ?? 'no reason was recorded')}. ${open}.`;
    case 'withdrawn': return `The prompt was withdrawn before the agent took it. ${open}.`;
    case 'asked': {
      const wait = run === null ? null : runWait(run);
      if (wait === null) return `The agent stopped to ask a person. ${open} to answer; I post nothing more for this run.`;
      if (wait.answer.kind === 'secure-input') return `${escaped(wait.message)}. Enter it on GitSpace's secure-input page, never in Slack: <${wait.answer.url}|Open secure input>. I post nothing more for this run.`;
      return `${escaped(wait.message)}. Answer it in GitSpace: <${workspacePage(env, task, wait.questionId)}|Open the question>. I post nothing more for this run.`;
    }
  }
}

/** Tells the asker's thread how `task` ended: in a DM in a normal message, as the DM's answers are; elsewhere in one only
 * the asker sees in the Slack thread, kept as an answer (`answer`) so they can share it. */
export async function postAssistantTask(env: Env, place: AssistantTaskPlace, task: AssistantTask, end: AssistantTaskEnd, answer: (text: string) => Promise<string>): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const text = assistantTaskText(env, task, end);
  // Slack's direct-message channel ids start with D.
  if (place.channelId.startsWith('D')) {
    await vault.slackSay({ channel: place.channelId, threadTs: null, text, blocks: null });
    return;
  }
  const blocks = slackAnswerBlocks({ threadTs: place.threadTs, text, answerId: await answer(text), share: true });
  await vault.slackReply({ channel: place.channelId, user: place.slackUserId, threadTs: place.threadTs, text, blocks });
}
