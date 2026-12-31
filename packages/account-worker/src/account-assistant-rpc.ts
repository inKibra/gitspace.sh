// The GitSpace assistant for an app its person uses, over MCP: `assistant.ask` (`gitspace_ask`), `assistant.wait`
// (`gitspace_wait`), and its browser for an app that browses itself (`assistant.browse`). The device that signed the call
// is the actor: what the assistant reads, changes and uses meets that connection's grant, verified again on every call
// (`assistant-caller.ts`), and what the connection gets (`mcp-way.ts`). The conversation is a chat in the thread's object
// (`assistant-thread.ts`), so an answer goes on when the call that asked it has ended: an app waits less long for a tool
// than an answer may take. The thread is the client's string (the MCP server sends its session id when the client names
// none) hashed with the signed-in person, so each person's threads are their own; a call without one starts a new
// thread, whose string the answer carries.
import { parse } from 'devalue';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { z } from 'zod';
import type { GitSpaceRpcContext, VerifiedDevice } from '@gitspace/protocol';
import type { DeviceScope } from '@gitspace/protocol/device-grant';
import { botSponsors } from '@gitspace/protocol/bots';
import { assistantAskContract, assistantBrowseContract, assistantWaitContract, type AssistantAnswer } from '@gitspace/protocol/rpc-contract';
import { WORKSPACE_STATE_TEXT } from '@gitspace/protocol-runtime/workspace-board';
import type { RuntimeRun } from '@gitspace/protocol-runtime/session-controls';
import { accountObject } from './account-objects.js';
import { BrowseSchema } from './assistant-browser.js';
import { runAssistantCalls, type AssistantActor } from './assistant-caller.js';
import { chatEntry, chatPlaces, type ChatRow } from './assistant-chat.js';
import { readAssistantTaskRun } from './assistant-tasks.js';
import { assistantThread, assistantThreadId, type AssistantThreadKey } from './assistant-thread.js';
import { boardEntries, boardProjects, workspaceUrl } from './board-rows.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { waitCaller } from './wait-link.js';

/** Characters of a question and of a thread string. */
const QUESTION_CHARACTERS = 4_000;
const THREAD_CHARACTERS = 256;
/** How long one call holds for what it waits for: under a minute, after which some apps give a tool up. */
const HOLD_MS = 45_000;
/** The longest one wait on the board holds (`WAIT_CALL_SECONDS`), and the shortest worth asking for. */
const BOARD_HOLD_SECONDS = 25;
const RUNS_ON: Partial<Record<RuntimeRun['state'], true>> = { queued: true, running: true };
const PeekSchema = z.object({ status: z.literal('ok'), value: z.object({ message: z.object({ text: z.string() }).nullable() }) });
const PromptedSchema = z.object({ prompt: z.string().trim().min(1) });

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A workspace whose agent an answer set to work; `requestId`: of the message it was sent, null for a workspace that was
 * started with one. */
interface SetToWork { projectId: string; workspaceId: string; requestId: string | null }
/** Those of `row`; of a workspace that was sent several messages, the last. */
function setToWork({ body }: ChatRow): SetToWork[] {
  const found = new Map<string, SetToWork>();
  for (const { state, workspace, requestId, tool, argsJson } of body.suggestions) {
    if (state !== 'done' || workspace === null) continue;
    if (requestId !== undefined || tool === 'workspace.create' && PromptedSchema.safeParse(JSON.parse(argsJson)).success) found.set(workspace.workspaceId, { ...workspace, requestId: requestId ?? null });
  }
  return [...found.values()];
}

export function assistantCloudProcedures(env: Env, deviceId: string, viewer: ProjectViewer, currentDevice: () => Promise<VerifiedDevice>) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const { principalId } = viewer;
  const actor: AssistantActor = { surface: 'mcp', deviceId };
  const keyOf = (thread: string): AssistantThreadKey => {
    if (thread === '' || thread.length > THREAD_CHARACTERS) throw new Error(`A thread is 1 to ${THREAD_CHARACTERS} characters`);
    return { surface: 'mcp', principalId, client: thread };
  };

  /** What the agent of a workspace last wrote, as its person reads it. */
  async function lastWords({ projectId, workspaceId }: SetToWork): Promise<string | null> {
    const outcome = await runAssistantCalls(env, actor, [{ path: 'workspace.peek', input: { projectId, workspaceId, files: false } }]);
    if (outcome.status !== 'answered' || outcome.response.headers.get('content-type')?.startsWith('application/json')) return null;
    return PeekSchema.safeParse(parse(await outcome.response.text())).data?.value.message?.text ?? null;
  }
  /** `row` as the app reads it now, with how each agent it set to work is doing. */
  async function told(thread: string, row: ChatRow, scope: DeviceScope): Promise<AssistantAnswer> {
    const [shown, people] = await Promise.all([accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerDirectory(viewer), accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople()]);
    const { directory } = shown, places = chatPlaces(directory), entry = chatEntry(row, places, env.ACCOUNT_URL);
    const board = new Map(boardEntries(shown, boardProjects(directory, scope, undefined), principalId, botSponsors(people), Date.now()).map((each) => [each.workspace.id, each]));
    const agents = await Promise.all(setToWork(row).map(async (target): Promise<AssistantAnswer['agents'][number] | null> => {
      const { projectId, workspaceId, requestId } = target, name = places.workspaces.get(workspaceId)?.name, now = board.get(workspaceId);
      if (name === undefined) return null;
      const run = requestId === null ? null : await readAssistantTaskRun(env, actor, { projectId, workspaceId, requestId });
      const working = run === null ? now?.state === 'working' || now?.state === 'not_started' : RUNS_ON[run.state] === true;
      return {
        projectId, workspaceId, name, url: workspaceUrl(env, projectId, workspaceId), working, state: now === undefined ? 'archived' : WORKSPACE_STATE_TEXT[now.state],
        needsYou: now?.needsYou ?? false, said: working ? null : run?.text ?? await lastWords(target),
      };
    }));
    return {
      thread, state: row.state === 'answering' ? 'working' : row.state, answer: entry.answer ?? entry.failure, subject: row.body.subject,
      changes: entry.changes.map(({ title, state, reason, confirmUrl, workspace }) => ({
        title, state: state === 'expired' ? 'failed' : state, reason, confirmUrl, workspace: workspace === null ? null : { ...workspace, url: workspaceUrl(env, workspace.projectId, workspace.workspaceId) },
      })),
      agents: agents.filter((agent) => agent !== null),
    };
  }

  const ask = server.implement(assistantAskContract).handler(async ({ input, errors }) => {
    const refuse = (why: string) => err(errors.OperationFailed({ operation: 'ask your GitSpace agent', message: why }));
    const question = input.question.trim();
    if (question === '') return refuse('Say what you want');
    if (question.length > QUESTION_CHARACTERS) return refuse(`A question is at most ${QUESTION_CHARACTERS} characters`);
    try {
      const thread = input.thread ?? crypto.randomUUID(), key = keyOf(thread), { scope } = await currentDevice();
      const asked = { id: crypto.randomUUID(), question, place: input.projectId == null ? null : { projectId: input.projectId, workspaceId: null }, deviceId, viewer, mcpThread: await assistantThreadId(key) };
      // Asked again after a release replaced the object, it is the exchange there already is.
      await acrossRelease(async () => (await assistantThread(env, key)).threadAsk(key, asked));
      return ok(await told(thread, await acrossRelease(async () => (await assistantThread(env, key)).threadWait(principalId, HOLD_MS)), scope));
    } catch (error) { return refuse(message(error)); }
  });
  const wait = server.implement(assistantWaitContract).handler(async ({ input, errors }) => {
    try {
      const key = keyOf(input.thread), { scope } = await currentDevice(), until = Date.now() + HOLD_MS;
      const row = await acrossRelease(async () => (await assistantThread(env, key)).threadWait(principalId, HOLD_MS));
      for (;;) {
        const now = await told(input.thread, row, scope), busy = now.agents.filter(({ working }) => working), seconds = Math.min(BOARD_HOLD_SECONDS, Math.floor((until - Date.now()) / 1000));
        // One that needs its person is told at once, whatever the others do.
        if (now.state === 'working' || busy.length === 0 || now.agents.some(({ needsYou }) => needsYou) || seconds < 1) return ok(now);
        const caller = await waitCaller(env, viewer, scope);
        const waited = await acrossRelease(async () => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).openWait(caller, { workspaceIds: busy.map(({ workspaceId }) => workspaceId), until: { kind: 'change' }, timeoutSeconds: seconds, callSeconds: seconds }));
        // A wait GitSpace would not take (too many at once) is the app's to ask for again.
        if (waited.status !== 'answer') return ok(now);
      }
    } catch (error) { return err(errors.OperationFailed({ operation: 'wait for your GitSpace agent', message: message(error) })); }
  });
  const browse = server.implement(assistantBrowseContract).handler(async ({ input, errors }) => {
    const parsed = BrowseSchema.safeParse(input);
    if (!parsed.success) return err(errors.OperationFailed({ operation: 'browse', message: parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ') }));
    try {
      // One browser for each connection: its next call goes on from the page this one left.
      const key = keyOf(`browser:${deviceId}`);
      return ok(await (await assistantThread(env, key)).threadBrowse(key, parsed.data, viewer));
    } catch (error) { return err(errors.OperationFailed({ operation: 'browse', message: message(error) })); }
  });
  return { ask, wait, browse };
}
