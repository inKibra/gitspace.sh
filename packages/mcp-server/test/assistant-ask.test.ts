// The two ways an app works with GitSpace over MCP (`mcp-way.ts`): through its person's agent, with `gitspace_ask` and
// `gitspace_wait` alone, or straight with the tools, those of the chosen plugins and the cloud browser among them. An ask
// that names no thread continues the MCP session's when the client sends one.
import { describe, expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import type { McpWay } from '@gitspace/protocol/mcp-way';
import { assistantAskContract, assistantBrowseContract, callPluginToolContract, gitspaceContract, listPluginToolsContract, type AssistantAnswer, type GitSpaceRpcContext } from '@gitspace/protocol/rpc-contract';
import { contractDigest, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { createGitSpaceMcpHandler } from '../src/index.js';

const key = encodeApiKey({
  version: 2, userId: 'mcp-assistant', deviceId: crypto.randomUUID(), signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(7)),
  rpcUrl: 'https://account.test/rpc', enrollUrl: 'https://account.test/v1/devices/enroll',
});
const answered = (thread: string): AssistantAnswer => ({ thread, state: 'answered', answer: 'Crumb is archived.', subject: null, changes: [{ title: 'Archive project Crumb', state: 'done', reason: null, confirmUrl: null, workspace: null }], agents: [] });

/** A client of a connection granted `capabilities` that works in `way`, sending `headers`; `asked` collects each
 * `assistant.ask` input, and `used` each call of a plugin's tool. */
async function connect(capabilities: string[], way: McpWay | null = null, headers: Record<string, string> = {}) {
  const asked: unknown[] = [], used: unknown[] = [];
  const server = serverRpc.context<GitSpaceRpcContext>();
  const ask = server.implement(assistantAskContract).handler(async ({ input }) => {
    asked.push(input);
    return ok(answered(input.thread ?? 'new-thread'));
  });
  const browse = server.implement(assistantBrowseContract).handler(async () => ok({ url: 'https://crumb.example/', title: 'Crumb', text: 'Crumb\nhttps://crumb.example/\n\n- button "Order" [ref=e1]', picture: 'anBlZw==' }));
  const list = server.implement(listPluginToolsContract).handler(async () => ok({
    tools: [{ name: 'linear_create_issue', plugin: 'Linear', description: 'Creates an issue.', inputSchema: { type: 'object', properties: { title: { type: 'string' } } }, annotations: { readOnlyHint: false } }], problems: [],
  }));
  const call = server.implement(callPluginToolContract).handler(async ({ input }) => {
    used.push(input);
    return ok({ result: { content: [{ type: 'text', text: 'Created CRM-7' }], isError: false } });
  });
  const rpc = createFetchHandler({ router: server.router({ assistant: { ask, browse }, mcp: { tools: { list, call } } }), endpoint: '/rpc', contractVersion: contractDigest(gitspaceContract), createContext: () => ({}) });
  const fetchMock = Object.assign(async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => rpc(new Request(input, init)), { preconnect: globalThis.fetch.preconnect });
  const handler = createGitSpaceMcpHandler({ key, capabilities, scope: { kind: 'user' }, way, fetch: fetchMock });
  const client = new Client({ name: 'gitspace-mcp-assistant', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), { requestInit: { headers }, fetch: (input, init) => handler.fetch(new Request(input, init)) }));
  return { client, asked, used };
}
const names = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);

describe('through the person\'s agent', () => {
  test('shows the app two tools and nothing else, and refuses the others by name', async () => {
    const { client } = await connect(['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control'], { kind: 'agent', plugins: true });
    try {
      expect(await names(client)).toEqual(['gitspace_ask', 'gitspace_wait']);
      await expect(client.callTool({ name: 'gitspace_board', arguments: {} })).rejects.toThrow('Unknown or unavailable tool');
      expect((await client.listPrompts()).prompts).toEqual([]);
    } finally { await client.close(); }
  });

  test('is a tool only for a connection that may prompt, and says that it may delete', async () => {
    const reader = await connect(['rpc.read', 'rpc.write']);
    try { expect((await names(reader.client)).filter((name) => name === 'gitspace_ask' || name === 'gitspace_wait')).toEqual([]); } finally { await reader.client.close(); }
    const prompting = await connect(['rpc.read', 'session.prompt']);
    try {
      const tool = (await prompting.client.listTools()).tools.find((candidate) => candidate.name === 'gitspace_ask');
      expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    } finally { await prompting.client.close(); }
  });

  test('continues the MCP session\'s thread when the client names none, and says what was changed', async () => {
    const { client, asked } = await connect(['rpc.read', 'session.prompt'], null, { 'mcp-session-id': 'session-crumb' });
    try {
      const result = await client.callTool({ name: 'gitspace_ask', arguments: { question: 'archive Crumb' } });
      expect(result.structuredContent).toEqual({ result: answered('session-crumb') });
      await client.callTool({ name: 'gitspace_ask', arguments: { question: 'and Ledger?', thread: 'mine' } });
      expect(asked).toEqual([{ question: 'archive Crumb', thread: 'session-crumb' }, { question: 'and Ledger?', thread: 'mine' }]);
    } finally { await client.close(); }
  });

  test('without a session id or a thread, the account starts a new thread', async () => {
    const { client, asked } = await connect(['rpc.read', 'session.prompt']);
    try {
      await client.callTool({ name: 'gitspace_ask', arguments: { question: 'what is waiting on me?' } });
      expect(asked).toEqual([{ question: 'what is waiting on me?' }]);
    } finally { await client.close(); }
  });
});

describe('straight with the tools', () => {
  const capabilities = ['rpc.read', 'rpc.write', 'session.prompt'];

  test('lists a chosen plugin\'s tools after GitSpace\'s own, and gives its answer as it came', async () => {
    const { client, used } = await connect(capabilities, { kind: 'tools', groups: { work: 'look' }, plugins: { 'linear-1': 'change' } });
    try {
      const { tools } = await client.listTools();
      expect(tools.at(-1)).toMatchObject({ name: 'linear_create_issue', description: 'Linear: Creates an issue.', annotations: { readOnlyHint: false } });
      expect(tools.map((tool) => tool.name)).toContain('gitspace_board');
      expect((await client.callTool({ name: 'linear_create_issue', arguments: { title: 'Rye' } })).content).toEqual([{ type: 'text', text: 'Created CRM-7' }]);
      expect(used).toEqual([{ name: 'linear_create_issue', arguments: { title: 'Rye' } }]);
    } finally { await client.close(); }
  });

  test.each<[string, McpWay | null]>([
    ['where none was chosen', { kind: 'tools', groups: { work: 'look' }, plugins: { 'linear-1': 'off' } }], ['for a connection from before the choice', null],
  ])('has no plugin\'s tool %s', async (_, way) => {
    const { client, used } = await connect(capabilities, way);
    try {
      expect(await names(client)).not.toContain('linear_create_issue');
      await expect(client.callTool({ name: 'linear_create_issue', arguments: {} })).rejects.toThrow('Unknown or unavailable tool');
      expect(used).toEqual([]);
    } finally { await client.close(); }
  });

  test('gives a page of the cloud browser as text and a picture', async () => {
    const { client } = await connect(capabilities, { kind: 'tools', groups: { browser: 'change' }, plugins: {} });
    try {
      expect(await names(client)).toEqual(['gitspace_browse']);
      expect((await client.callTool({ name: 'gitspace_browse', arguments: { steps: [{ do: 'open', url: 'https://crumb.example/' }] } })).content).toEqual([
        { type: 'text', text: 'Crumb\nhttps://crumb.example/\n\n- button "Order" [ref=e1]' }, { type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' },
      ]);
    } finally { await client.close(); }
  });
});
