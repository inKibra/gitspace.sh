import { describe, expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { contractDigest, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import type { EnvironmentRevision } from '@gitspace/protocol/environment-revisions';
import { gitspaceContract, listEnvironmentRevisionsContract, type GitSpaceRpcContext } from '@gitspace/protocol/rpc-contract';
import { createGitSpaceMcpHandler } from '../src/index.js';

const key = encodeApiKey({
  version: 2, userId: 'owner', deviceId: crypto.randomUUID(), signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(9)),
  rpcUrl: 'https://account.test/rpc', enrollUrl: 'https://account.test/v1/devices/enroll',
});

const saved: EnvironmentRevision = {
  n: 1, state: 'saved', baseN: null, snapshot: { instructions: 'Run bun test.', profiles: [], browser: { origins: [] } },
  summary: 'First revision', by: 'owner', via: null, at: 1_764_000_000_000, source: 'lead',
  decidedBy: null, decidedAt: null, declineReason: null, imported: null,
};

/** The account's revision list, whose `current` is the same object as its saved entry in `revisions`, as the
 * project authority returns it. */
function account(): typeof globalThis.fetch {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const list = server.implement(listEnvironmentRevisionsContract).handler(async () => ok({ current: saved, revisions: [saved], importState: 'done', lifecycleRetiredAt: null }));
  const rpc = createFetchHandler({ router: server.router({ environment: { revisions: { list } } }), endpoint: '/rpc', contractVersion: contractDigest(gitspaceContract), createContext: () => ({}) });
  return Object.assign(async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => rpc(new Request(input, init)), { preconnect: globalThis.fetch.preconnect });
}

describe('tool results holding a repeated object', () => {
  test('are plain JSON, one copy per reference, not an encoded envelope', async () => {
    const handler = createGitSpaceMcpHandler({ key, capabilities: ['rpc.read'], scope: { kind: 'user' }, fetch: account() });
    const client = new Client({ name: 'gitspace-repeated-objects-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), { fetch: (input, init) => handler.fetch(new Request(input, init)) }));
    try {
      const result = await client.callTool({ name: 'gitspace_environment_revisions_list', arguments: { projectId: 'bakery' } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ result: { current: saved, revisions: [saved], importState: 'done', lifecycleRetiredAt: null } });
      expect(JSON.stringify(result.content)).not.toContain('$gitspace');
    } finally { await client.close(); }
  });
});
