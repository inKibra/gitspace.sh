// `assistant.chat.*`: a person's own chat with GitSpace (`assistant-chat.ts`), for whoever calls, from a signed-in browser
// only: an MCP client or a script that acts as them reads none of it. Every answer is written for what they may see now.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext, VerifiedDevice } from '@gitspace/protocol';
import { CHAT_QUESTION_MAX, type ChatEntry } from '@gitspace/protocol/assistant-chat';
import {
  askChatContract, clearChatContract, deleteChatEntryContract, doChatSuggestionContract, followChatContract, readChatContract, searchChatContract, startedFromChatContract,
} from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';
import { chatEntry, chatExcerpt, chatObject, chatPlaces, ChatWrittenSchema, type ChatPlaces, type ChatRow } from './assistant-chat.js';
import { makeSuggestion, suggestionCall } from './assistant-suggestions.js';
import { assistantPrompt } from './assistant-tasks.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Each line of `stream`, parsed as an event of an answer being written. */
async function* written(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) yield ChatWrittenSchema.parse(JSON.parse(line));
  }
}

export function chatCloudProcedures(env: Env, viewer: ProjectViewer, currentDevice: () => Promise<VerifiedDevice>) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const { principalId } = viewer;
  /** The caller's chat, for a browser of theirs, and that browser. */
  const own = async () => {
    const device = await currentDevice();
    if (device.kind !== 'browser') throw new Error('A chat with GitSpace is read only in its person’s own signed-in browser');
    return { deviceId: device.deviceId, chat: chatObject(env, principalId) };
  };
  const placesNow = async (): Promise<ChatPlaces> => chatPlaces((await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerDirectory(viewer)).directory);
  const shown = async (row: ChatRow): Promise<ChatEntry> => chatEntry(row, await placesNow(), env.ACCOUNT_URL);

  const read = server.implement(readChatContract).handler(async ({ input, errors }) => {
    try {
      const { chat } = await own();
      const [page, places] = await Promise.all([acrossRelease(() => chat.chatPage(principalId, input)), placesNow()]);
      return ok({ entries: page.rows.map((row) => chatEntry(row, places, env.ACCOUNT_URL)), older: page.older, newer: page.newer });
    } catch (error) { return err(errors.OperationFailed({ operation: 'read your chat', message: message(error) })); }
  });
  const search = server.implement(searchChatContract).handler(async ({ input, errors }) => {
    try {
      const { chat } = await own();
      const rows = await acrossRelease(() => chat.chatSearch(principalId, input.query));
      return ok(rows.map(({ id, body }) => ({ id, askedAt: new Date(body.at).toISOString(), question: body.question, excerpt: chatExcerpt(body, input.query) })));
    } catch (error) { return err(errors.OperationFailed({ operation: 'search your chat', message: message(error) })); }
  });
  const ask = server.implement(askChatContract).handler(async ({ input, errors }) => {
    const refuse = (why: string) => err(errors.OperationFailed({ operation: 'ask GitSpace', message: why }));
    const question = input.question.trim();
    if (question === '') return refuse('Write a question first');
    if (question.length > CHAT_QUESTION_MAX) return refuse(`A question is at most ${CHAT_QUESTION_MAX} characters`);
    try {
      const { chat, deviceId } = await own();
      return ok(await shown(await acrossRelease(() => chat.chatAsk(principalId, { id: input.id, question, place: input.place, deviceId, viewer }))));
    } catch (error) { return refuse(message(error)); }
  });
  const follow = server.implement(followChatContract).stream(async function* ({ input, errors, signal }) {
    try {
      const { chat } = await own();
      for await (const event of written(await acrossRelease(() => chat.chatFollow(principalId, input.id)))) {
        if (signal.aborted) return;
        yield ok(event);
      }
      yield ok({ type: 'entry', entry: await shown(await chat.chatEntry(principalId, input.id)) });
    } catch (error) { yield err(errors.OperationFailed({ operation: 'read the answer', message: message(error) })); }
  });
  const press = server.implement(doChatSuggestionContract).handler(async ({ input, errors }) => {
    try {
      const { chat, deviceId } = await own();
      const kept = await acrossRelease(() => chat.chatTake(principalId, input.id, input.nonce));
      const settle = async (outcome: Parameters<typeof chat.chatSettle>[3]) => ok(await shown(await chat.chatSettle(principalId, input.id, input.nonce, outcome)));
      const call = suggestionCall(kept.tool, kept.argsJson);
      if (call === null) return await settle({ state: 'failed', reason: 'Its arguments no longer match the change' });
      const outcome = await makeSuggestion(env, { surface: 'web', deviceId }, call);
      if (outcome.status === 'confirm') return await settle({ state: 'confirm', confirmUrl: outcome.confirmation.url });
      if (outcome.status !== 'done') return await settle({ state: 'failed', reason: outcome.reason });
      return await settle({ state: 'done', workspace: outcome.workspace ?? assistantPrompt(call) });
    } catch (error) { return err(errors.OperationFailed({ operation: 'make the change', message: message(error) })); }
  });
  const started = server.implement(startedFromChatContract).handler(async ({ input, errors }) => {
    try {
      const { chat } = await own();
      return ok(await shown(await acrossRelease(() => chat.chatStarted(principalId, input.id, { projectId: input.projectId, workspaceId: input.workspaceId }))));
    } catch (error) { return err(errors.OperationFailed({ operation: 'note the workspace', message: message(error) })); }
  });
  const remove = server.implement(deleteChatEntryContract).handler(async ({ input, errors }) => {
    try {
      const { chat } = await own();
      await acrossRelease(() => chat.chatDelete(principalId, input.id));
      return ok({});
    } catch (error) { return err(errors.OperationFailed({ operation: 'delete it', message: message(error) })); }
  });
  const clear = server.implement(clearChatContract).handler(async ({ errors }) => {
    try {
      const { chat } = await own();
      await acrossRelease(() => chat.chatClear(principalId));
      return ok({});
    } catch (error) { return err(errors.OperationFailed({ operation: 'delete your chat', message: message(error) })); }
  });
  return { read, search, ask, follow, do: press, started, delete: remove, clear };
}
