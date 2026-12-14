// `assistant.ask` (map §4i, A11): the GitSpace assistant for a client, usually an MCP connection's
// `gitspace_assistant_ask`. The device that signed the call is the actor: the assistant's read-only tools run through
// its grant, verified again on every call (`assistant-caller.ts`). The thread is the client's string (the MCP server
// sends its session id when the client names none) hashed with the signed-in person, so each person's threads are
// their own; a call without one starts a new thread, whose string the answer carries. Suggestions come back as tool
// calls the client may make itself. A suggested prompt to a workspace carries its task's request id
// (`assistant-tasks.ts`) and names it in `task`, so the client's own call starts that run, which the client follows
// with MCP Tasks.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { z } from 'zod';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { assistantAskContract } from '@gitspace/protocol/rpc-contract';
import { toolName } from '@gitspace/mcp-server/catalog';
import { askAssistant } from './assistant.js';
import { assistantTaskRequestId } from './assistant-tasks.js';
import { assistantThreadId, type AssistantThreadKey } from './assistant-thread.js';
import type { ProjectViewer } from './project-authority.js';

/** Characters of a question and of a thread string. */
const QUESTION_CHARACTERS = 4_000;
const THREAD_CHARACTERS = 256;
const ArgumentsSchema = z.record(z.string(), z.unknown());
const PromptArgumentsSchema = z.looseObject({ projectId: z.string(), workspaceId: z.string(), conversationId: z.undefined().optional(), command: z.looseObject({ type: z.literal('prompt') }) });
const PROMPT_TOOL = toolName('runtime.session');

export function assistantCloudProcedures(env: Env, deviceId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const ask = server.implement(assistantAskContract).handler(async ({ input, errors }) => {
    const refuse = (message: string) => err(errors.OperationFailed({ operation: 'ask the GitSpace assistant', message }));
    const question = input.question.trim();
    if (question.length > QUESTION_CHARACTERS) return refuse(`A question is at most ${QUESTION_CHARACTERS} characters`);
    const thread = input.thread ?? crypto.randomUUID();
    if (thread === '' || thread.length > THREAD_CHARACTERS) return refuse(`A thread is 1 to ${THREAD_CHARACTERS} characters`);
    try {
      const key: AssistantThreadKey = { surface: 'mcp', principalId: viewer.principalId, client: thread };
      const reply = await askAssistant(env, { actor: { surface: 'mcp', deviceId }, viewer, key, question, channelProject: input.projectId ?? null, context: null, agent: true });
      const threadId = await assistantThreadId(key);
      const suggestions = reply.suggestions.map((suggestion) => {
        const args = ArgumentsSchema.parse(JSON.parse(suggestion.argumentsJson));
        const prompt = suggestion.tool === PROMPT_TOOL ? PromptArgumentsSchema.safeParse(args) : undefined;
        if (!prompt?.success) return { tool: suggestion.tool, arguments: args, why: suggestion.why, task: null };
        const requestId = assistantTaskRequestId(threadId, suggestion.nonce);
        return { tool: suggestion.tool, arguments: { ...prompt.data, command: { ...prompt.data.command, requestId } }, why: suggestion.why, task: { projectId: prompt.data.projectId, workspaceId: prompt.data.workspaceId, requestId } };
      });
      return ok({ answer: reply.text, thread, subject: reply.subject, suggestions });
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
  });
  return { ask };
}
