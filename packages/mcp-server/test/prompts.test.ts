import { describe, expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import { ASSISTANT_SKILLS } from '@gitspace/protocol/assistant-skills';
import { DEFAULT_SKILLS } from '@gitspace/protocol/default-skills';
import { gitspaceContract, readSkillContract, skillLibraryContract, type GitSpaceRpcContext } from '@gitspace/protocol/rpc-contract';
import { contractDigest, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { buildReadOnlyCatalog } from '../src/catalog.js';
import { createGitSpaceMcpHandler } from '../src/index.js';

const key = encodeApiKey({
  version: 2, userId: 'mcp-prompts', deviceId: crypto.randomUUID(), signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(9)),
  rpcUrl: 'https://account.test/rpc', enrollUrl: 'https://account.test/v1/devices/enroll',
});
const PROMPTING = ['rpc.read', 'rpc.write', 'session.prompt'];

async function connect(capabilities: string[]) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  // The caller's own list has space-goal and commit-style on, and drafts written but not offered; the team's space-goal,
  // space-chain and commit-style, with space-artifacts off.
  const skill = (id: string, change: { enabled?: boolean; offered?: boolean } = {}) => ({
    id, description: `When ${id}`, source: 'gitspace' as const, enabled: true, standard: { projectSpaceEnabled: true, workspacesEnabled: true }, assignments: [], offered: true, revision: 1, written: null, ...change,
  });
  const library = server.implement(skillLibraryContract).handler(async ({ input }) => ok(input.scope === 'personal'
    ? [skill('space-goal'), skill('commit-style'), skill('drafts', { offered: false })] : [skill('space-goal'), skill('space-chain'), skill('commit-style'), skill('space-artifacts', { enabled: false })]));
  const read = server.implement(readSkillContract).handler(async ({ input }) => ok({ id: input.id, text: DEFAULT_SKILLS[input.id] ?? `${input.scope} ${input.id}` }));
  const rpc = createFetchHandler({ router: server.router({ skills: { library, read } }), endpoint: '/rpc', contractVersion: contractDigest(gitspaceContract), createContext: () => ({}) });
  const fetchMock = Object.assign(async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => rpc(new Request(input, init)), { preconnect: globalThis.fetch.preconnect });
  const handler = createGitSpaceMcpHandler({ key, capabilities, scope: { kind: 'user' }, fetch: fetchMock });
  const client = new Client({ name: 'gitspace-mcp-prompts', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), { fetch: (input, init) => handler.fetch(new Request(input, init)) }));
  return client;
}

describe('assistant skills over MCP', () => {
  test('prompts/list and prompts/get return every assistant skill', async () => {
    const client = await connect(PROMPTING);
    try {
      const { prompts } = await client.listPrompts();
      expect(prompts.map((prompt) => prompt.name).sort()).toEqual(Object.keys(ASSISTANT_SKILLS).sort());
      expect(prompts.every((prompt) => (prompt.description ?? '').length > 0)).toBe(true);
      const got = await client.getPrompt({ name: 'assistant-waiting' });
      expect(got.messages).toEqual([{ role: 'user', content: { type: 'text', text: ASSISTANT_SKILLS['assistant-waiting']! } }]);
    } finally { await client.close(); }
  });

  test('gitspace://assistant-skills/{id} is listed and reads the skill', async () => {
    const client = await connect(PROMPTING);
    try {
      const { resourceTemplates } = await client.listResourceTemplates();
      expect(resourceTemplates.map((template) => template.uriTemplate)).toContain('gitspace://assistant-skills/{id}');
      const { resources } = await client.listResources();
      expect(resources.map((resource) => resource.uri)).toContain('gitspace://assistant-skills/assistant-pull-request');
      const read = await client.readResource({ uri: 'gitspace://assistant-skills/assistant-pull-request' });
      expect(read.contents).toEqual([{ uri: 'gitspace://assistant-skills/assistant-pull-request', mimeType: 'text/markdown', text: ASSISTANT_SKILLS['assistant-pull-request']! }]);
      await expect(client.readResource({ uri: 'gitspace://assistant-skills/space-goal' })).rejects.toThrow();
    } finally { await client.close(); }
  });

  test('a client without session.prompt sees none', async () => {
    const client = await connect(['rpc.read', 'rpc.write']);
    try {
      expect((await client.listPrompts()).prompts).toEqual([]);
      await expect(client.getPrompt({ name: 'assistant-waiting' })).rejects.toThrow();
      expect((await client.listResourceTemplates()).resourceTemplates.map((template) => template.uriTemplate)).not.toContain('gitspace://assistant-skills/{id}');
      expect((await client.listResources()).resources.map((resource) => resource.uri).filter((uri) => uri.startsWith('gitspace://assistant-skills/'))).toEqual([]);
      await expect(client.readResource({ uri: 'gitspace://assistant-skills/assistant-waiting' })).rejects.toThrow();
    } finally { await client.close(); }
  });

  test('gitspace://skills/{id} lists and reads each skill offered to MCP clients once, the caller\'s own before the team\'s', async () => {
    const client = await connect(PROMPTING);
    try {
      expect((await client.listResources()).resources.filter((resource) => resource.uri.startsWith('gitspace://skills/')).map((resource) => resource.uri).sort())
        .toEqual(['gitspace://skills/commit-style', 'gitspace://skills/space-chain', 'gitspace://skills/space-goal']);
      for (const [id, text] of [['space-goal', DEFAULT_SKILLS['space-goal']!], ['commit-style', 'personal commit-style']] as const) {
        const read = await client.readResource({ uri: `gitspace://skills/${id}` });
        expect(read.contents).toEqual([{ uri: `gitspace://skills/${id}`, mimeType: 'text/markdown', text }]);
      }
      for (const id of ['space-artifacts', 'drafts']) await expect(client.readResource({ uri: `gitspace://skills/${id}` })).rejects.toThrow();
    } finally { await client.close(); }
  });

  test('every tool a skill names is in the assistant\'s read-only catalog', () => {
    const names = new Set(buildReadOnlyCatalog({ capabilities: PROMPTING, scope: { kind: 'user' } }).map((entry) => entry.name));
    for (const text of Object.values(ASSISTANT_SKILLS)) {
      const named = [...text.matchAll(/\bgitspace_[a-z_]+/g)].map((match) => match[0]);
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((name) => !names.has(name))).toEqual([]);
    }
  });
});
