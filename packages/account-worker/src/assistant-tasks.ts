// Tasks from the GitSpace assistant (map §4e, A9, Q13, Q14): a prompt to a workspace the asker confirmed with Do it
// runs as an ordinary run of that workspace's main conversation, under the request id `assistant:<threadId>:<nonce>`.
// The workspace watches its turn (`automation-turns.ts`) and reports its start and its end, or its stop to ask a
// person, to the thread's object (`AssistantThreadDO.runTurnChanged`); nothing polls. The thread posts "started" once
// and the outcome once: in a DM a message that the outcome then replaces, elsewhere a message only the asker sees, with
// Share. A run that waits on a person gets the link where they answer (the secure-input page for a secret, else the
// question's card in the workspace); Slack never asks for a value. Over MCP a suggested prompt carries the same request
// id, so the client's own call is an MCP Task following that run.
import { parse } from 'devalue';
import { z } from 'zod';
import { RuntimeRunSchema, type RuntimeRun } from '@gitspace/protocol-runtime/session-controls';
import { runWait } from '@gitspace/protocol-runtime/run-wait';
import { extractVerdictDetail } from '@gitspace/runtime-workspace-do';
import { accountObject } from './account-objects.js';
import { runAssistantCalls, type AssistantActor, type AssistantCall } from './assistant-caller.js';
import { assistantThread, assistantThreadId, type AssistantTaskActor, type AssistantThreadKey } from './assistant-thread.js';
import { ASSISTANT_REQUEST_PREFIX } from './automation-turns.js';
import { escaped } from './slack-app.js';
import { slackAnswerBlocks } from './slack-actions.js';

/** A prompt the asker sent to a workspace from a suggestion. */
export interface AssistantTask { requestId: string; projectId: string; workspaceId: string }
/** Where a task posts: the asker's Slack thread. */
export interface AssistantTaskPlace { teamId: string; channelId: string; threadTs: string; principalId: string; slackUserId: string }
export type AssistantTaskUpdate =
  | { stage: 'started' }
  | { stage: 'ended'; outcome: 'finished' | 'failed' | 'withdrawn' | 'asked'; run: RuntimeRun | null; verdict?: string | null; review?: boolean };

/** Characters of the agent's reply an outcome quotes. */
const REPLY_CHARACTERS = 1_500;

/** A prompt to the workspace's main conversation (no `conversationId`): only its turns are reported. */
const PromptCallSchema = z.looseObject({ conversationId: z.undefined().optional(), command: z.looseObject({ type: z.literal('prompt') }) });
const StartedCallSchema = z.object({ projectId: z.string(), workspaceId: z.string(), conversationId: z.undefined().optional(), command: z.object({ type: z.literal('prompt'), requestId: z.string().startsWith(ASSISTANT_REQUEST_PREFIX) }) });
const AnsweredSchema = z.object({ status: z.literal('ok'), value: z.object({ run: RuntimeRunSchema }) });

/** The request id of suggestion `nonce`'s prompt in the thread `threadId`. */
export function assistantTaskRequestId(threadId: string, nonce: string): string {
  return `${ASSISTANT_REQUEST_PREFIX}${threadId}:${nonce}`;
}

/** Suggestion `nonce`'s call as Do it makes it: a prompt to the main conversation (`runtime.session`, command `prompt`,
 * no `conversationId`; `suggest_change` refuses any other) gets the task's request id, so its workspace watches its
 * turn; any other call is returned as it is, and posts no "Started". */
export async function assistantTaskCall(key: AssistantThreadKey, nonce: string, call: AssistantCall): Promise<AssistantCall> {
  const prompt = call.path === 'runtime.session' ? PromptCallSchema.safeParse(call.input) : undefined;
  if (!prompt?.success) return call;
  return { path: call.path, input: { ...prompt.data, command: { ...prompt.data.command, requestId: assistantTaskRequestId(await assistantThreadId(key), nonce) } } };
}

/** After `call` (from `assistantTaskCall`) was answered: a task prompt is kept by the asker's Slack thread, which posts
 * that it started. Any other call, or a thread that is not in Slack, posts nothing. */
export async function assistantTaskStarted(env: Env, input: { key: AssistantThreadKey; actor: AssistantActor; call: AssistantCall }): Promise<void> {
  const { key, actor, call } = input;
  const started = call.path === 'runtime.session' ? StartedCallSchema.safeParse(call.input) : undefined;
  if (!started?.success || key.surface !== 'slack' || actor.surface !== 'slack') return;
  const task: AssistantTask = { requestId: started.data.command.requestId, projectId: started.data.projectId, workspaceId: started.data.workspaceId };
  await (await assistantThread(env, key)).taskStarted(key.principalId, actor, task);
}

/** `task`'s run as `actor` reads it (`runtime.session` command `run`); null when it cannot be read. */
export async function readAssistantTaskRun(env: Env, actor: AssistantTaskActor, task: AssistantTask): Promise<RuntimeRun | null> {
  const outcome = await runAssistantCalls(env, actor, [{ path: 'runtime.session', input: { projectId: task.projectId, workspaceId: task.workspaceId, command: { type: 'run', requestId: task.requestId } } }]);
  if (outcome.status !== 'answered' || outcome.response.headers.get('content-type')?.startsWith('application/json')) return null;
  const answered = AnsweredSchema.safeParse(parse(await outcome.response.text()));
  return answered.success && answered.data.value.run.state !== 'missing' ? answered.data.value.run : null;
}

/** The workspace's page, opening question `question` when given. */
function workspacePage(env: Env, task: AssistantTask, question?: string): string {
  const page = new URL('/', env.ACCOUNT_URL);
  page.search = new URLSearchParams({ project: task.projectId, workspace: task.workspaceId, ...(question === undefined ? {} : { question }) }).toString();
  return page.href;
}

/** What the thread is told of `task`, in Slack mrkdwn. */
export function assistantTaskText(env: Env, task: AssistantTask, update: AssistantTaskUpdate): string {
  const open = `<${workspacePage(env, task)}|Open the workspace>`;
  if (update.stage === 'started') return `Started: the workspace's agent is working on it. ${open}. I post here when its turn ends or it stops to ask.`;
  const { run } = update;
  switch (update.outcome) {
    case 'finished': {
      const reply = run?.text?.trim() ?? '';
      const extracted = reply ? extractVerdictDetail(reply) : null;
      const fallback = !reply && update.review ? update.verdict?.replace(/\s+/gu, ' ').trim() || null : null;
      const verdict = extracted?.explicit ? extracted.verdict : fallback;
      if (verdict !== null) {
        const header = `*Verdict:* ${escaped(verdict)}`;
        if (!reply) return `${header}\n${open}.`;
        const cut = reply.length > REPLY_CHARACTERS ? `${reply.slice(0, REPLY_CHARACTERS)}…` : reply;
        return `${header}\n${escaped(cut).split('\n').map((line) => `> ${line}`).join('\n')}\n${open}.`;
      }
      if (!reply) {
        return update.review
          ? `The agent finished with no reply (no verdict recorded). ${open}.`
          : `The agent finished. ${open} to read its reply.`;
      }
      const cut = reply.length > REPLY_CHARACTERS ? `${reply.slice(0, REPLY_CHARACTERS)}…` : reply;
      const quoted = escaped(cut).split('\n').map((line) => `> ${line}`).join('\n');
      return update.review
        ? `The agent finished (no explicit verdict was given):\n${quoted}\n${open}.`
        : `The agent finished:\n${quoted}\n${open}.`;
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

/** Posts `update` to the asker's thread and returns the message's ts when it can be updated (a DM's). In a DM the
 * start is a normal message (`slackTs` none yet), as the DM's answers are, and the end replaces it; elsewhere each is a
 * message only the asker sees in the Slack thread, kept as an answer (`answer`) so they can share it. */
export async function postAssistantTask(env: Env, place: AssistantTaskPlace, task: AssistantTask, update: AssistantTaskUpdate, slackTs: string | null, answer: (text: string) => Promise<string>): Promise<string | null> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const text = assistantTaskText(env, task, update);
  // Slack's direct-message channel ids start with D.
  if (place.channelId.startsWith('D')) {
    if (slackTs !== null) {
      await vault.slackUpdate({ channel: place.channelId, ts: slackTs, text });
      return slackTs;
    }
    return (await vault.slackSay({ channel: place.channelId, threadTs: null, text, blocks: null })).ts;
  }
  const answerId = await answer(text);
  const blocks = await slackAnswerBlocks(env, { ...place, text, answerId, suggestions: [], share: true });
  await vault.slackReply({ channel: place.channelId, user: place.slackUserId, threadTs: place.threadTs, text, blocks });
  return null;
}
