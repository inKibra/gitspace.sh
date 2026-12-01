import { env } from 'cloudflare:workers';
import { afterEach, expect, test, vi } from 'vitest';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { principalObject } from '../src/account-objects.js';
import { createCloudRuntimeMcp } from '../src/runtime-mcp.js';

afterEach(() => { vi.restoreAllMocks(); });

const URL_ = 'https://orchard-tools.example/mcp';

/** A server whose `pick` answers `picked`, served in-process for every request to `URL_`. */
function serveTools() {
  const handler = createMcpHandler(() => {
    const server = new Server({ name: 'orchard', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'pick', inputSchema: { type: 'object', properties: {} } }] }));
    server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'picked' }] }));
    return server;
  });
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const request = new Request(input, init);
    return request.url.startsWith(URL_) ? handler.fetch(request) : real(request);
  });
}

test('a cloud runtime tool call is audited as the owner: no turn principal reaches it until the session principal', async () => {
  serveTools();
  const projectId = crypto.randomUUID(), workspaceId = crypto.randomUUID();
  const vaultKey = credentialProtocolBase64.encode(new Uint8Array(32).fill(5));
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey });
  await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey });
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'Orchard', repositoryReference: null, baseBranch: 'main', createdBy: 'user' });
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'pick', branch: 'main', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  const connections = principalObject(env.USER_MCP_CONNECTIONS, env.ACCOUNT_ID);
  await connections.create(env.ACCOUNT_ID, { id: 'orchard', label: 'Orchard', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: URL_, headers: [] }, timeoutMs: 5_000 });
  await authority.putMcpGrant({ connectionId: 'orchard', enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0, createdBy: env.ACCOUNT_ID });

  const result = await createCloudRuntimeMcp(env, { projectId, workspaceId }).invoke({ connectionId: 'orchard', name: 'pick', arguments: {} });
  expect(JSON.stringify(result.value)).toContain('picked');
  expect((await connections.listAudit(env.ACCOUNT_ID, null)).filter(event => event.type === 'tool-invocation').map(event => [event.principalId, event.toolName, event.outcome])).toEqual([
    [env.ACCOUNT_ID, 'pick', 'started'], [env.ACCOUNT_ID, 'pick', 'succeeded'],
  ]);
});
