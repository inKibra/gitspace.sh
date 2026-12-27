// `gitspace_board` over MCP: a read-only tool for a connection granted only `rpc.read`, whose result, optional fields left
// out or present, matches the output schema the client validates it against.
import { expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { contractDigest, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import { boardContract, gitspaceContract, type Board, type GitSpaceRpcContext } from '@gitspace/protocol/rpc-contract';
import { createGitSpaceMcpHandler } from '../src/index.js';

const key = encodeApiKey({
  version: 2, userId: 'mcp-board', deviceId: crypto.randomUUID(), signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(9)),
  rpcUrl: 'https://account.test/rpc', enrollUrl: 'https://account.test/v1/devices/enroll',
});
const place = { projectId: 'crumb', phase: 'code' as const, since: null, heldBy: [], url: 'https://account.test/?project=crumb&workspace=menu' };
const board: Board = {
  asOf: '2026-12-24T10:00:00.000Z', open: 2, needsYou: 1, totals: { working: 0, person_turn: 0, question: 1, approval: 0, conflict: 0, failed: 0, not_started: 1 },
  projects: [{ projectId: 'crumb', name: 'Crumb & Co', open: 2, archived: 3 }], moreProjects: 0, nextOffset: null,
  workspaces: [
    { ...place, workspaceId: 'menu', name: 'Menu', state: 'question', stateText: 'waiting for an answer', needsYou: true, waitingOn: { kind: 'ask', title: 'Rye or wheat?' }, pullRequests: [{ number: 42, state: 'open', checks: 'passing' }] },
    { ...place, workspaceId: 'oven', name: 'Oven', state: 'not_started', stateText: 'nothing has run yet', needsYou: false },
  ],
};

test('a read-only connection lists gitspace_board as read-only and reads the board, for one project when it names one', async () => {
  const asked: unknown[] = [];
  const server = serverRpc.context<GitSpaceRpcContext>();
  const read = server.implement(boardContract).handler(async ({ input }) => { asked.push(input); return ok(board); });
  const rpc = createFetchHandler({ router: server.router({ board: read }), endpoint: '/rpc', contractVersion: contractDigest(gitspaceContract), createContext: () => ({}) });
  const fetchMock = Object.assign(async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => rpc(new Request(input, init)), { preconnect: globalThis.fetch.preconnect });
  const handler = createGitSpaceMcpHandler({ key, capabilities: ['rpc.read'], scope: { kind: 'user' }, fetch: fetchMock });
  const client = new Client({ name: 'gitspace-board-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), { fetch: (input, init) => handler.fetch(new Request(input, init)) }));
  try {
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === 'gitspace_board');
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    const whole = await client.callTool({ name: 'gitspace_board', arguments: {} });
    expect(whole.isError).toBeFalsy();
    expect(whole.structuredContent).toEqual({ result: board });
    await client.callTool({ name: 'gitspace_board', arguments: { projectId: 'crumb', offset: 30 } });
    expect(asked).toEqual([{}, { projectId: 'crumb', offset: 30 }]);
  } finally { await client.close(); }
  // Listing the whole catalog, with the schema of each tool, takes the first connection about 5 s on a busy computer.
}, 20_000);
