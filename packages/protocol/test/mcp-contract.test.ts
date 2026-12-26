import { describe, expect, it } from 'bun:test';
import {
  mcpConnectionDraftSchema,
  mcpConnectionSchema,
  projectMcpGrantSchema,
} from '../src/mcp-contract.js';

const timestamp = '2026-08-31T00:00:00.000Z';

describe('MCP protocol records', () => {
  it('requires pinned bunx and npx package arguments', () => {
    const base = {
      id: 'stdio',
      label: 'Pinned stdio',
      enabled: true,
      target: { kind: 'machine' as const, machineId: 'machine-a' },
      timeoutMs: 30_000,
    };
    expect(mcpConnectionDraftSchema.safeParse({
      ...base,
      transport: { type: 'stdio', command: 'bunx', args: ['@modelcontextprotocol/server-filesystem@1.2.3'], cwd: null, environment: [] },
    }).success).toBe(true);
    expect(mcpConnectionDraftSchema.safeParse({
      ...base,
      transport: { type: 'stdio', command: 'npx', args: ['--yes', '@modelcontextprotocol/server-filesystem@latest'], cwd: null, environment: [] },
    }).success).toBe(false);
  });

  it('requires loopback HTTP and SSE endpoints to be machine-pinned', () => {
    expect(mcpConnectionDraftSchema.safeParse({
      id: 'paper',
      label: 'Paper Desktop',
      enabled: true,
      target: { kind: 'workspace' },
      transport: { type: 'http', url: 'http://127.0.0.1:29979/mcp', headers: [] },
      timeoutMs: 5_000,
    }).success).toBe(false);
    expect(mcpConnectionDraftSchema.safeParse({
      id: 'paper',
      label: 'Paper Desktop',
      enabled: true,
      target: { kind: 'machine', machineId: 'macbook-a' },
      transport: { type: 'http', url: 'http://127.0.0.1:29979/mcp', headers: [] },
      timeoutMs: 5_000,
    }).success).toBe(true);
  });

  it('refuses what is no address at all as a wrong url', () => {
    const parsed = mcpConnectionDraftSchema.safeParse({ id: 'ledger', label: 'Ledger', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://', headers: [] }, timeoutMs: 5_000 });
    expect(parsed.error?.issues.map(({ path }) => path.join('.'))).toEqual(['transport.url']);
  });

  it('accepts Composio only as an authority-created canonical connection', () => {
    const composio = {
      principalId: 'principal-a',
      scope: 'personal',
      id: 'composio-github-a',
      label: 'Work GitHub',
      enabled: true,
      target: { kind: 'cloud' },
      transport: { type: 'composio', toolkit: 'github', connectedAccountId: 'ca_test', toolPolicy: { groups: { readOnly: false, write: false, destructive: false }, allow: ['GITHUB_SEARCH_ISSUES'], deny: [] } },
      timeoutMs: 30_000,
      status: 'ready',
      statusMessage: null,
      statusCheckedAt: timestamp,
      serverFingerprint: null,
      serverVersion: null,
      revision: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    expect(mcpConnectionSchema.safeParse(composio).success).toBe(true);
    expect(mcpConnectionDraftSchema.safeParse(composio).success).toBe(false);
  });

  it('round-trips canonical connection and independent grant records', () => {
    const record = mcpConnectionSchema.parse({
      principalId: 'principal-a',
      scope: 'team',
      id: 'remote-http',
      label: 'Remote HTTP',
      enabled: true,
      target: { kind: 'workspace' },
      transport: {
        type: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: [{ name: 'Authorization', secret: { source: 'project', name: 'MCP_REMOTE_TOKEN' } }],
      },
      timeoutMs: 30_000,
      status: 'ready',
      statusMessage: null,
      statusCheckedAt: timestamp,
      serverFingerprint: 'sha256:abc',
      serverVersion: '1.0.0',
      revision: 3,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const grant = projectMcpGrantSchema.parse({
      projectId: 'project-a',
      connectionId: record.id,
      enabled: false,
      projectSpaceEnabled: false,
      workspacesEnabled: false,
      revision: 2,
      createdBy: 'machine-a',
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    expect(record.transport).toEqual({
      type: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: [{ name: 'Authorization', secret: { source: 'project', name: 'MCP_REMOTE_TOKEN' } }],
    });
    expect(grant.enabled).toBe(false);
  });

  it('names a sign-in client on HTTP and SSE drafts without ever carrying its secret', () => {
    const draft = {
      id: 'slack',
      label: 'Slack',
      enabled: true,
      target: { kind: 'workspace' as const },
      transport: { type: 'http', url: 'https://mcp.slack.test/mcp', headers: [], signIn: { method: 'preregistered', clientId: 'crumb-client', hasSecret: true, clientSecret: 'shh' } },
      timeoutMs: 5_000,
    };
    const parsed = mcpConnectionDraftSchema.parse(draft);
    expect(parsed.transport).toEqual({ type: 'http', url: 'https://mcp.slack.test/mcp', headers: [], signIn: { method: 'preregistered', clientId: 'crumb-client', hasSecret: true } });
    expect(mcpConnectionDraftSchema.safeParse({ ...draft, transport: { ...draft.transport, signIn: { method: 'preregistered', clientId: ' ', hasSecret: false } } }).success).toBe(false);
    expect(mcpConnectionDraftSchema.parse({ ...draft, transport: { type: 'sse', url: 'https://mcp.slack.test/sse', headers: [], signIn: { method: 'metadata-document' } } }).transport).toMatchObject({ signIn: { method: 'metadata-document' } });
    expect(mcpConnectionDraftSchema.parse({ ...draft, transport: { type: 'http', url: 'https://mcp.slack.test/mcp', headers: [] } }).transport).not.toHaveProperty('signIn');
  });

  it('takes a value kept on the machine only for a server pinned to one, whose id names its file', () => {
    const draft = { id: 'ledger', label: 'Ledger', enabled: true, target: { kind: 'machine', machineId: 'machine-a' }, timeoutMs: 30_000,
      transport: { type: 'stdio', command: '/usr/local/bin/ledger-mcp', args: [], cwd: null, environment: [{ name: 'LEDGER_KEY', secret: { source: 'machine', name: 'LEDGER_KEY' } }] } };
    expect(mcpConnectionDraftSchema.parse(draft).transport).toMatchObject({ environment: [{ secret: { source: 'machine', name: 'LEDGER_KEY' } }] });
    expect(mcpConnectionDraftSchema.safeParse({ ...draft, target: { kind: 'workspace' } }).error?.issues.map((issue) => issue.message)).toEqual(['A value kept on a machine is only for a server pinned to that machine']);
    expect(mcpConnectionDraftSchema.safeParse({ ...draft, id: '../ledger' }).error?.issues.map((issue) => issue.message)).toEqual(['A connection that takes values kept on its machine needs an id of letters, digits, dots, dashes and underscores']);
    expect(mcpConnectionDraftSchema.safeParse({ ...draft, id: '../ledger', transport: { ...draft.transport, environment: [{ name: 'LEDGER_KEY', secret: { source: 'project', name: 'LEDGER_KEY' } }] } }).success).toBe(true);
  });
});
