// `gitspace_assistant_ask` over MCP (map §4i, A11): a tool for a connection that may prompt, annotated as a
// non-destructive open-world call; an ask that names no thread continues the MCP session's when the client sends one,
// and the answer's suggestions are calls the client can make itself.
import { describe, expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import { assistantAskContract, gitspaceContract, type GitSpaceRpcContext } from '@gitspace/protocol/rpc-contract';
import { contractDigest, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { createGitSpaceMcpHandler } from '../src/index.js';

const key = encodeApiKey({
  version: 2, userId: 'mcp-assistant', deviceId: crypto.randomUUID(), signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(7)),
  rpcUrl: 'https://account.test/rpc', enrollUrl: 'https://account.test/v1/devices/enroll',
});

/** A client of a connection granted `capabilities`, sending `headers`; `asked` collects each `assistant.ask` input. */
async function connect(capabilities: string[], headers: Record<string, string> = {}) {
  const asked: unknown[] = [];
  const server = serverRpc.context<GitSpaceRpcContext>();
  const ask = server.implement(assistantAskContract).handler(async ({ input }) => {
    asked.push(input);
    return ok({ answer: 'Archive it yourself.', thread: input.thread ?? 'new-thread', subject: null, suggestions: [{ tool: 'gitspace_project_archive', arguments: { projectId: 'crumb', expectedRevision: 2 }, why: 'It is finished.', task: null }] });
  });
  const rpc = createFetchHandler({ router: server.router({ assistant: { ask } }), endpoint: '/rpc', contractVersion: contractDigest(gitspaceContract), createContext: () => ({}) });
  const fetchMock = Object.assign(async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => rpc(new Request(input, init)), { preconnect: globalThis.fetch.preconnect });
  const handler = createGitSpaceMcpHandler({ key, capabilities, scope: { kind: 'user' }, fetch: fetchMock });
  const client = new Client({ name: 'gitspace-mcp-assistant', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), { requestInit: { headers }, fetch: (input, init) => handler.fetch(new Request(input, init)) }));
  return { client, asked };
}

describe('gitspace_assistant_ask', () => {
  test('is a tool only for a connection that may prompt, annotated as non-destructive and open-world', async () => {
    const reader = await connect(['rpc.read', 'rpc.write']);
    try {
      expect((await reader.client.listTools()).tools.map((tool) => tool.name)).not.toContain('gitspace_assistant_ask');
    } finally { await reader.client.close(); }
    const prompting = await connect(['rpc.read', 'session.prompt']);
    try {
      const tool = (await prompting.client.listTools()).tools.find((candidate) => candidate.name === 'gitspace_assistant_ask');
      expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    } finally { await prompting.client.close(); }
  });

  test('continues the MCP session\'s thread when the client names none, and returns suggestions as calls', async () => {
    const { client, asked } = await connect(['rpc.read', 'session.prompt'], { 'mcp-session-id': 'session-crumb' });
    try {
      const result = await client.callTool({ name: 'gitspace_assistant_ask', arguments: { question: 'should we archive Crumb?' } });
      expect(result.structuredContent).toEqual({ result: { answer: 'Archive it yourself.', thread: 'session-crumb', subject: null, suggestions: [{ tool: 'gitspace_project_archive', arguments: { projectId: 'crumb', expectedRevision: 2 }, why: 'It is finished.', task: null }] } });
      await client.callTool({ name: 'gitspace_assistant_ask', arguments: { question: 'and Ledger?', thread: 'mine' } });
      expect(asked).toEqual([{ question: 'should we archive Crumb?', thread: 'session-crumb' }, { question: 'and Ledger?', thread: 'mine' }]);
    } finally { await client.close(); }
  });

  test('without a session id or a thread, the account starts a new thread', async () => {
    const { client, asked } = await connect(['rpc.read', 'session.prompt']);
    try {
      await client.callTool({ name: 'gitspace_assistant_ask', arguments: { question: 'what is waiting on me?' } });
      expect(asked).toEqual([{ question: 'what is waiting on me?' }]);
    } finally { await client.close(); }
  });
});
