import { describe, expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import { accountRpcAuthority } from '@gitspace/protocol/account-rpc';
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { mcpToolGroup } from '@gitspace/protocol/mcp-way';
import { ASSISTANT_ALLOW, ASSISTANT_DENY, assistantCandidate, buildReadOnlyCatalog, buildToolCatalog, excluded, isReadOnly } from '../src/catalog.js';
import { createGitSpaceMcpHandler } from '../src/index.js';

const key = encodeApiKey({
  version: 2, userId: 'mcp-catalog', deviceId: crypto.randomUUID(), signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(9)),
  rpcUrl: 'https://account.test/rpc', enrollUrl: 'https://account.test/v1/devices/enroll',
});
const readGrant = { capabilities: ['rpc.read'], scope: { kind: 'user' as const } };
const fullGrant = { capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'operator.decide', 'account.admin', 'fleet.control', 'deployment.control'], scope: { kind: 'user' as const } };

async function handlerTools(capabilities: string[]) {
  const handler = createGitSpaceMcpHandler({ key, capabilities, scope: { kind: 'user' } });
  const client = new Client({ name: 'gitspace-mcp-catalog', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), { fetch: (input, init) => handler.fetch(new Request(input, init)) }));
  try { return (await client.listTools()).tools; } finally { await client.close(); }
}

describe('shared tool catalog', () => {
  test('the handler lists exactly the catalog built for its grant', async () => {
    for (const grant of [readGrant, fullGrant]) {
      expect((await handlerTools([...grant.capabilities])).map((tool) => tool.name)).toEqual(buildToolCatalog(grant).map((entry) => entry.name));
    }
  });

  test('with only rpc.read, the read-only catalog is the handler\'s read-only tools minus the reviewed exclusions', async () => {
    const handlerReadOnly = (await handlerTools(['rpc.read'])).filter((tool) => tool.annotations?.readOnlyHint === true);
    const byName = new Map(buildToolCatalog(readGrant).map((entry) => [entry.name, entry.path]));
    const expected = handlerReadOnly.map((tool) => tool.name).filter((name) => {
      const path = byName.get(name)!;
      return gitspaceContract.procedures.get(path)?._def.kind === 'query' && accountRpcAuthority(path) === 'cloud' && !ASSISTANT_DENY[path];
    });
    expect(buildReadOnlyCatalog(readGrant).map((entry) => entry.name)).toEqual(expected);
    expect(expected).toContain('gitspace_needs_you_list');
  });

  test('a mutation never appears, whatever its annotation', () => {
    const mutations = [...gitspaceContract.procedures].filter(([, procedure]) => procedure._def.kind === 'mutation');
    expect(mutations.length).toBeGreaterThan(0);
    const paths = new Set(buildReadOnlyCatalog(fullGrant).map((entry) => entry.path));
    for (const [path] of mutations) {
      expect(isReadOnly(path)).toBe(false);
      expect(paths.has(path)).toBe(false);
    }
    for (const path of paths) expect(gitspaceContract.procedures.get(path)?._def.kind).toBe('query');
  });

  test('excluded and machine-authority paths are absent', () => {
    const paths = buildReadOnlyCatalog(fullGrant).map((entry) => entry.path);
    expect(paths.filter((path) => excluded(path) || accountRpcAuthority(path) === 'machine')).toEqual([]);
    expect([...gitspaceContract.procedures.keys()].some((path) => isReadOnly(path) && accountRpcAuthority(path) === 'machine')).toBe(true);
    expect(paths).not.toContain('terminals.list');
  });

  test('every read-only path is reviewed into the allowed or denied table, never both', () => {
    const candidates = [...gitspaceContract.procedures.keys()].filter(assistantCandidate);
    expect(candidates.filter((path) => !ASSISTANT_ALLOW[path] && !ASSISTANT_DENY[path])).toEqual([]);
    expect(candidates.filter((path) => ASSISTANT_ALLOW[path] && ASSISTANT_DENY[path])).toEqual([]);
    const reviewed = [...Object.keys(ASSISTANT_ALLOW), ...Object.keys(ASSISTANT_DENY)];
    expect(reviewed.filter((path) => !assistantCandidate(path))).toEqual([]);
  });

  test('lists no Review Guide worksheet or Inspector service tool, which the account never served', () => {
    const names = buildToolCatalog(fullGrant).map((entry) => entry.name);
    expect(names.filter((name) => /^gitspace_inspector_(guide_(analyze|submit)|services_)/u.test(name))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['gitspace_inspector_guide_put', 'gitspace_runtime_services']));
  });

  test('every tool is in a group a person can choose', () => {
    const everything = buildToolCatalog({ ...fullGrant, capabilities: [...fullGrant.capabilities, 'devices.manage'] });
    expect(everything.filter((entry) => mcpToolGroup(entry.path) === null).map((entry) => entry.path)).toEqual([]);
  });

  test('a connection that works with the tools has those of its groups: only what reads where it may only look', () => {
    const entries = buildToolCatalog({ ...fullGrant, way: { kind: 'tools', groups: { work: 'look', environment: 'change', people: 'off' }, plugins: {} } });
    expect(new Set(entries.map((entry) => mcpToolGroup(entry.path)))).toEqual(new Set(['work', 'environment']));
    expect(entries.filter((entry) => mcpToolGroup(entry.path) === 'work' && !isReadOnly(entry.path))).toEqual([]);
    expect(entries.map((entry) => entry.name)).toEqual(expect.arrayContaining(['gitspace_board', 'gitspace_configuration_values_put']));
  });
});
