// `gitspace_wait_for` over MCP: a client without Tasks holds a call and goes on with its handle; a Tasks client gets a task
// it reads and cancels. The account's side is a fake wait whose answer the test sets.
import { expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport, type ClientOptions } from '@modelcontextprotocol/client';
import { contractDigest, err, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { z } from 'zod';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import { gitspaceContract, waitForContract, type GitSpaceRpcContext, type WaitAnswer } from '@gitspace/protocol/rpc-contract';
import { createGitSpaceMcpHandler } from '../src/index.js';

const TASKS = 'io.modelcontextprotocol/tasks';
const keyFor = (userId: string) => encodeApiKey({
  version: 2, userId, deviceId: crypto.randomUUID(), signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(9)),
  rpcUrl: 'https://account.test/rpc', enrollUrl: 'https://account.test/v1/devices/enroll',
});
const times = { asked: '2026-12-24T10:00:00.000Z', until: new Date(Date.now() + 600_000).toISOString(), asOf: '2026-12-24T10:04:00.000Z', moreWorkspaces: 0 };
const waiting: WaitAnswer = { ...times, outcome: 'still waiting', handle: 'wait-1', command: "curl -fs -m 60 --retry 100000 --retry-delay 1 --retry-all-errors --retry-max-time 87000 'https://account.test/wait/sealed-ticket'", workspaces: [] };
const happened: WaitAnswer = {
  ...times, outcome: 'happened', workspaces: [{
    projectId: 'crumb', workspaceId: 'menu', name: 'Menu', met: true, url: 'https://account.test/?project=crumb&workspace=menu', between: ['a person\'s turn (the agent finished)'],
    before: { state: 'working', stateText: 'working', phase: 'code', needsYou: false },
    now: { state: 'question', stateText: 'waiting for an answer', phase: 'code', needsYou: true, waitingOn: { kind: 'ask', title: 'Rye or wheat?' } },
  }],
};
const ask = { projectId: 'crumb', until: { kind: 'state', states: ['question'] } };

/** The account over one wait, answering `answer` until it is cancelled. */
function account(answer: WaitAnswer = waiting) {
  const state: { answer: WaitAnswer | null; calls: unknown[] } = { answer, calls: [] };
  const server = serverRpc.context<GitSpaceRpcContext>();
  const waitFor = server.implement(waitForContract).handler(async ({ input, errors }) => {
    state.calls.push(input);
    if (state.answer === null) return err(errors.WaitNotFound({ handle: input.handle ?? '' }));
    if (!input.cancel) return ok(state.answer);
    state.answer = null;
    return ok({ ...times, outcome: 'cancelled' as const, workspaces: [] });
  });
  const rpc = createFetchHandler({ router: server.router({ waitFor }), endpoint: '/rpc', contractVersion: contractDigest(gitspaceContract), createContext: () => ({}) });
  const fetch = Object.assign(async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => rpc(new Request(input, init)), { preconnect: globalThis.fetch.preconnect });
  const handler = (key = keyFor('maya')) => createGitSpaceMcpHandler({ key, capabilities: ['rpc.read'], scope: { kind: 'user' }, fetch });
  return { state, handler };
}
/** An MCP endpoint as the account worker serves it. */
interface Handler { fetch(request: Request): Promise<Response> }
async function connect(handler: Handler, options: ClientOptions = {}) {
  const client = new Client({ name: 'gitspace-wait-test', version: '1.0.0' }, options);
  await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), { fetch: (input, init) => handler.fetch(new Request(input, init)) }));
  return client;
}
const tasksClient = (handler: Handler) => connect(handler, { versionNegotiation: { mode: 'auto' }, capabilities: { extensions: { [TASKS]: {} } } });
/** `tools/call` as a 2026-07-28 Tasks client sends it: the SDK's `Client` takes only complete results. */
async function startWait(handler: Handler) {
  const response = await handler.fetch(new Request('https://account.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'gitspace_wait_for' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gitspace_wait_for', arguments: ask, _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'raw-tasks-client', version: '1.0.0' }, 'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASKS]: {} } },
    } } }),
  }));
  expect(response.status).toBe(200);
  return z.object({ result: z.looseObject({ resultType: z.string(), taskId: z.string().optional() }) }).parse(await response.json()).result;
}
const TaskSchema = z.looseObject({ taskId: z.string(), status: z.string(), ttlMs: z.number().nullable(), pollIntervalMs: z.number().optional(), result: z.looseObject({}).optional() });
const getTask = (client: Client, taskId: string) => client.request({ method: 'tasks/get', params: { taskId } }, TaskSchema);

test('a read-only client without Tasks gets the answer, or a handle its next call goes on with', async () => {
  const { state, handler } = account();
  const client = await connect(handler());
  try {
    expect((await client.listTools()).tools.find((tool) => tool.name === 'gitspace_wait_for')?.annotations?.readOnlyHint).toBe(true);
    expect((await client.callTool({ name: 'gitspace_wait_for', arguments: ask })).structuredContent).toEqual({ result: waiting });
    state.answer = happened;
    expect((await client.callTool({ name: 'gitspace_wait_for', arguments: { handle: 'wait-1' } })).structuredContent).toEqual({ result: happened });
    expect(state.calls).toEqual([ask, { handle: 'wait-1' }]);
  } finally { await client.close(); }
});

test('a Tasks client gets a task that works until the board answers, and completes with the tool’s own result', async () => {
  const { state, handler } = account();
  const mcp = handler();
  const started = await startWait(mcp);
  expect(started).toMatchObject({ resultType: 'task', status: 'working', pollIntervalMs: 5_000 });
  expect(state.calls).toEqual([{ ...ask, callSeconds: 0 }]);
  const taskId = z.string().parse(started.taskId);
  const client = await tasksClient(mcp);
  try {
    expect(await getTask(client, taskId)).toMatchObject({ status: 'working' });
    state.answer = happened;
    expect(await getTask(client, taskId)).toMatchObject({ status: 'completed', result: { resultType: 'complete', structuredContent: { result: happened } } });
    expect(state.calls.slice(1)).toEqual([{ handle: 'wait-1', callSeconds: 0 }, { handle: 'wait-1', callSeconds: 0 }]);
  } finally { await client.close(); }
});

test('cancelling the task cancels the wait, and another caller neither reads nor cancels it', async () => {
  const { state, handler } = account();
  const mcp = handler();
  const taskId = z.string().parse((await startWait(mcp)).taskId);
  const other = await tasksClient(handler(keyFor('sam')));
  const client = await tasksClient(mcp);
  try {
    for (const method of ['tasks/get', 'tasks/cancel']) expect(await other.request({ method, params: { taskId } }, z.looseObject({})).catch((failure: unknown) => failure)).toMatchObject({ code: -32602 });
    expect(state.calls).toHaveLength(1);
    await client.request({ method: 'tasks/cancel', params: { taskId } }, z.looseObject({}));
    expect(state.calls.at(-1)).toEqual({ handle: 'wait-1', cancel: true });
    expect(await getTask(client, taskId)).toMatchObject({ status: 'cancelled' });
  } finally { await client.close(); await other.close(); }
});

test('a wait that holds already answers a Tasks client at once, without a task', async () => {
  const { handler } = account({ ...happened, already: true });
  expect(await startWait(handler())).toMatchObject({ resultType: 'complete', structuredContent: { result: { outcome: 'happened', already: true } } });
});
