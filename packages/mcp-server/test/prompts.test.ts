import { describe, expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import { ASSISTANT_SKILLS } from '@gitspace/protocol/assistant-skills';
import { DEFAULT_SKILLS } from '@gitspace/protocol/default-skills';
import { gitspaceContract, listSkillsContract, type GitSpaceRpcContext } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_GITSPACE_SKILLS } from '@gitspace/protocol/skills-contract';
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
  // The caller's own list has space-goal and space-review on; the team's space-goal and space-chain, and space-artifacts off.
  const on = (id: string, enabled = true) => ({ ...DEFAULT_GITSPACE_SKILLS.find((skill) => skill.id === id)!, enabled, revision: 1 });
  const list = server.implement(listSkillsContract).handler(async ({ input }) => ok(input.scope === 'personal' ? [on('space-goal'), on('space-review')] : [on('space-goal'), on('space-chain'), on('space-artifacts', false)]));
  const rpc = createFetchHandler({ router: server.router({ skills: { list } }), endpoint: '/rpc', contractVersion: contractDigest(gitspaceContract), createContext: () => ({}) });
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

  test('gitspace://skills/{id} lists and reads each skill on in the caller\'s own list or the team\'s, once', async () => {
    const client = await connect(PROMPTING);
    try {
      expect((await client.listResources()).resources.filter((resource) => resource.uri.startsWith('gitspace://skills/')).map((resource) => resource.uri).sort()).toEqual(['gitspace://skills/space-chain', 'gitspace://skills/space-goal', 'gitspace://skills/space-review']);
      for (const id of ['space-goal', 'space-review', 'space-chain']) {
        const read = await client.readResource({ uri: `gitspace://skills/${id}` });
        expect(read.contents).toEqual([{ uri: `gitspace://skills/${id}`, mimeType: 'text/markdown', text: DEFAULT_SKILLS[id]! }]);
      }
      await expect(client.readResource({ uri: 'gitspace://skills/space-artifacts' })).rejects.toThrow();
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
