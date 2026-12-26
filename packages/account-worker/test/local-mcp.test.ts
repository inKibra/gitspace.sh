import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ComposioPluginGateway } from '../src/composio-plugins.js';
import type { McpConnectionDraft } from '@gitspace/protocol';
import {
  McpConnectionRevisionConflictError,
  UserMcpConnectionsDO,
} from '../src/local-mcp.js';
import {
  connectionGrant,
  ProjectAuthorityDO,
  ProjectMcpGrantRevisionConflictError,
} from '../src/project-authority.js';

const mcpEnv = env as typeof env & {
  USER_MCP_CONNECTIONS: DurableObjectNamespace<UserMcpConnectionsDO>;
  PROJECT_AUTHORITY: DurableObjectNamespace<ProjectAuthorityDO>;
};

const stdioDraft: McpConnectionDraft = {
  id: 'local-stdio',
  label: 'Local stdio',
  enabled: true,
  target: { kind: 'workspace' },
  transport: {
    type: 'stdio',
    command: '/opt/gitspace/bin/fake-mcp',
    args: ['--stdio'],
    cwd: null,
    environment: [{ name: 'FAKE_TOKEN', secret: { source: 'project', name: 'MCP_FAKE_TOKEN' } }],
  },
  timeoutMs: 5_000,
};

function remoteDraft(type: 'http' | 'sse'): McpConnectionDraft {
  return {
    id: `local-${type}`,
    label: `Local ${type.toUpperCase()}`,
    enabled: true,
    target: { kind: 'workspace' },
    transport: {
      type,
      url: `https://mcp.example.test/${type}`,
      headers: [{ name: 'Authorization', secret: { source: 'project', name: 'MCP_HTTP_TOKEN' } }],
    },
    timeoutMs: 10_000,
  };
}

describe('ComposioPluginGateway', () => {
  it('reports an honest unavailable catalog and refuses authorization without a Worker secret', async () => {
    const gateway = new ComposioPluginGateway({} as Env);
    await expect(gateway.catalog()).resolves.toEqual({ configured: false, toolkits: [] });
    await expect(gateway.authorize('principal-a', 'github', 'https://gitspace.test/callback')).rejects.toThrow();
  });
});

describe('UserMcpConnectionsDO', () => {
  it('round-trips stdio, Streamable HTTP, and SSE records with references but no secret values', async () => {
    const stub = mcpEnv.USER_MCP_CONNECTIONS.getByName('mcp-roundtrip');
    const records = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => [
      authority.create('principal-a', 'personal', stdioDraft),
      authority.create('principal-a', 'personal', remoteDraft('http')),
      authority.create('principal-a', 'personal', remoteDraft('sse')),
    ]);

    expect(records.map((record) => record.transport.type)).toEqual(['stdio', 'http', 'sse']);
    expect(JSON.stringify(records)).toContain('MCP_FAKE_TOKEN');
    expect(JSON.stringify(records)).not.toContain('super-secret-value');
    expect(records.every((record) => record.revision === 1)).toBe(true);
  });

  it('enforces optimistic revisions and redacts status and audit credentials', async () => {
    const stub = mcpEnv.USER_MCP_CONNECTIONS.getByName('mcp-revisions');
    const created = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.create('principal-a', 'personal', stdioDraft));
    await expect(runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.update(
      'principal-a',
      created.id,
      created.revision + 1,
      { ...stdioDraft, label: 'Changed' },
    ))).rejects.toBeInstanceOf(McpConnectionRevisionConflictError);

    const status = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.recordStatus({
      principalId: 'principal-a',
      connectionId: created.id,
      observedRevision: created.revision,
      status: 'failed',
      message: 'Authorization: super-secret-value',
    }));
    const audit = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.appendAudit({
      principalId: 'principal-a',
      projectId: 'project-a',
      connectionId: created.id,
      machineId: 'machine-a',
      type: 'connection-failure',
      toolName: null,
      outcome: 'failed',
      message: 'Bearer super-secret-value',
    }));
    expect(status.statusMessage).not.toContain('super-secret-value');
    expect(audit.message).not.toContain('super-secret-value');
  });

  it('stores Composio plugins without credentials and consumes authorization state once', async () => {
    const stub = mcpEnv.USER_MCP_CONNECTIONS.getByName('mcp-composio');
    const created = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.createComposio('principal-a', 'personal', {
      id: 'composio-github-a',
      label: 'Work GitHub',
      toolkit: 'github',
      connectedAccountId: 'ca_test',
      state: 'state-test',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    expect(created).toMatchObject({
      target: { kind: 'cloud' },
      // Whoever connected it chose nothing: what deletes things starts off.
      transport: { type: 'composio', toolkit: 'github', connectedAccountId: 'ca_test', toolPolicy: { groups: { readOnly: true, write: true, destructive: false }, allow: [], deny: [] } },
      status: 'connecting',
    });
    expect(JSON.stringify(created)).not.toContain('oauth-token');
    const chosen = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.createComposio('principal-a', 'personal', {
      id: 'composio-linear-a', label: 'Linear', toolkit: 'linear', connectedAccountId: 'ca_linear', state: 'state-linear', expiresAt: new Date(Date.now() + 60_000).toISOString(), groups: { readOnly: true, write: false, destructive: true },
    }));
    expect(chosen.transport).toMatchObject({ toolPolicy: { groups: { readOnly: true, write: false, destructive: true } } });
    await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.consumeComposioAuthorization('principal-a', 'state-test'));
    await expect(runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.consumeComposioAuthorization('principal-a', 'state-test'))).rejects.toThrow(/already used/u);
    const ready = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.updateComposioStatus('principal-a', created.id, 'ready', null));
    const toolPolicy = { groups: { readOnly: true, write: true, destructive: false }, allow: ['GITHUB_DELETE_REPO'], deny: ['GITHUB_CREATE_ISSUE'] };
    const updated = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.updateComposioTools('principal-a', created.id, ready.revision, toolPolicy));
    expect(updated.transport).toMatchObject({ toolPolicy });
    // Off everywhere and on again, it is still signed in, with the same tools.
    const toggled = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => {
      const off = authority.setEnabled('principal-a', created.id, updated.revision, false);
      return [off, authority.setEnabled('principal-a', created.id, off.revision, true)];
    });
    expect(toggled.map(({ enabled, status, transport }) => ({ enabled, status, transport }))).toEqual([false, true].map((enabled) => ({ enabled, status: 'ready', transport: updated.transport })));
  });

  it('migrates stored allow-lists: untouched plugins allow everything, curated plugins keep exactly their tools', async () => {
    const stub = mcpEnv.USER_MCP_CONNECTIONS.getByName('mcp-composio-legacy');
    const migrated = await runInDurableObject(stub, (authority: UserMcpConnectionsDO, state) => {
      const insert = (id: string, allowedTools: string[]) => state.storage.sql.exec(
        'INSERT INTO mcp_connections(connection_id,principal_id,label,enabled,target_json,transport_json,timeout_ms,status,status_message,status_checked_at,server_fingerprint,server_version,revision,created_at,updated_at,scope) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, 'principal-a', id, 1, JSON.stringify({ kind: 'cloud' }),
        JSON.stringify({ type: 'composio', toolkit: 'notion', connectedAccountId: `ca_${id}`, allowedTools }),
        30_000, 'ready', null, null, null, null, 4, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'personal',
      );
      insert('untouched', []);
      insert('curated', ['NOTION_SEARCH_NOTION_PAGE']);
      authority.migrateLegacyComposioTransports();
      return { untouched: authority.get('principal-a', 'untouched'), curated: authority.get('principal-a', 'curated') };
    });
    expect(migrated.untouched).toMatchObject({ revision: 4, transport: { toolPolicy: { groups: { readOnly: true, write: true, destructive: true }, allow: [], deny: [] } } });
    expect(migrated.curated?.transport).toEqual({
      type: 'composio', toolkit: 'notion', connectedAccountId: 'ca_curated',
      toolPolicy: { groups: { readOnly: false, write: false, destructive: false }, allow: ['NOTION_SEARCH_NOTION_PAGE'], deny: [] },
    });
  });

  it('reads the account’s connections from before scopes as the team’s and anyone else’s as their own; the first Owner’s new own ones stay theirs', async () => {
    const stub = mcpEnv.USER_MCP_CONNECTIONS.getByName('mcp-scope-migration');
    const listed = await runInDurableObject(stub, (authority: UserMcpConnectionsDO, state) => {
      state.storage.sql.exec('DROP TABLE mcp_connections');
      state.storage.sql.exec(`CREATE TABLE mcp_connections(connection_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, label TEXT NOT NULL, enabled INTEGER NOT NULL,
        target_json TEXT NOT NULL, transport_json TEXT NOT NULL, timeout_ms INTEGER NOT NULL, status TEXT NOT NULL, status_message TEXT, status_checked_at TEXT,
        server_fingerprint TEXT, server_version TEXT, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      const insert = (id: string, principalId: string) => state.storage.sql.exec(
        'INSERT INTO mcp_connections VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, principalId, id, 1, JSON.stringify({ kind: 'workspace' }), JSON.stringify(remoteDraft('http').transport),
        5_000, 'ready', null, null, null, null, 2, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z',
      );
      insert('ledger', mcpEnv.ACCOUNT_ID);
      insert('maya-ledger', 'p-maya');
      authority.migrateScope(mcpEnv.ACCOUNT_ID);
      authority.migrateScope(mcpEnv.ACCOUNT_ID);
      authority.create(mcpEnv.ACCOUNT_ID, 'personal', { ...remoteDraft('http'), id: 'owner-ledger' });
      const ids = (principalId: string, scope: 'team' | 'personal') => authority.list(principalId, scope).map((connection) => connection.id);
      return { team: ids(mcpEnv.ACCOUNT_ID, 'team'), ownersOwn: ids(mcpEnv.ACCOUNT_ID, 'personal'), mayas: ids('p-maya', 'personal'), mayasAsTeam: ids('p-maya', 'team') };
    });
    expect(listed).toEqual({ team: ['ledger'], ownersOwn: ['owner-ledger'], mayas: ['maya-ledger'], mayasAsTeam: [] });
  });

  it('stores Paper Desktop as machine-pinned direct Streamable HTTP', async () => {
    const stub = mcpEnv.USER_MCP_CONNECTIONS.getByName('mcp-paper');
    const paper = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => authority.create('principal-a', 'personal', {
      id: 'paper',
      label: 'Paper Desktop',
      enabled: true,
      target: { kind: 'machine', machineId: 'macbook-a' },
      transport: { type: 'http', url: 'http://127.0.0.1:29979/mcp', headers: [] },
      timeoutMs: 5_000,
    }));
    expect(paper.target).toEqual({ kind: 'machine', machineId: 'macbook-a' });
    expect(paper.transport).toEqual({ type: 'http', url: 'http://127.0.0.1:29979/mcp', headers: [] });
  });

  it('keeps the tools a server last listed, without a revision, and none before it first answers', async () => {
    const stub = mcpEnv.USER_MCP_CONNECTIONS.getByName('mcp-listed-tools');
    const kept = await runInDurableObject(stub, (authority: UserMcpConnectionsDO) => {
      const created = authority.create('principal-a', 'personal', { id: 'ledger', label: 'Ledger', enabled: true, target: { kind: 'machine', machineId: 'ledger-cloud-2' }, transport: { type: 'stdio', command: '/usr/local/bin/ledger-mcp', args: [], cwd: null, environment: [] }, timeoutMs: 5_000 });
      const before = authority.listedTools('principal-a', 'ledger');
      authority.recordTools('principal-a', 'ledger', [{ name: 'pick', description: 'Picks a row' }]);
      return { before, after: authority.listedTools('principal-a', 'ledger'), revisions: [created.revision, authority.get('principal-a', 'ledger')?.revision] };
    });
    expect(kept).toEqual({ before: null, after: [{ name: 'pick', description: 'Picks a row' }], revisions: [1, 1] });
  });

  it('hands a queued test only to the machine it is for, once, and an object made before tests starts and keeps its connections', async () => {
    const stub = mcpEnv.USER_MCP_CONNECTIONS.getByName('mcp-tests');
    const claimed = await runInDurableObject(stub, async (authority: UserMcpConnectionsDO, state) => {
      authority.create('principal-a', 'personal', { ...remoteDraft('http'), id: 'kept' });
      state.storage.sql.exec('DROP TABLE mcp_connection_tests');
      const reopened = new UserMcpConnectionsDO(state, mcpEnv);
      await state.blockConcurrencyWhile(async () => {});
      const call = { start: { type: 'stdio' as const, command: '/usr/local/bin/ledger-mcp', args: ['--stdio'], cwd: null }, timeoutMs: 5_000 };
      reopened.queueTest('test-1', 'ledger-cloud-2', call);
      reopened.queueTest('test-2', 'ledger-cloud-2', call);
      const claims = [reopened.claimTest('test-1', 'ledger-old'), reopened.claimTest('test-1', 'ledger-cloud-2'), reopened.claimTest('test-1', 'ledger-cloud-2')];
      reopened.dropTest('test-2');
      return { claims, dropped: reopened.claimTest('test-2', 'ledger-cloud-2'), kept: reopened.get('principal-a', 'kept')?.id, call };
    });
    expect(claimed).toEqual({ claims: [null, claimed.call, null], dropped: null, kept: 'kept', call: claimed.call });
  });
});

describe('ProjectAuthorityDO MCP grants', () => {
  it('keeps project grants independent and disables without deleting', async () => {
    const stub = mcpEnv.PROJECT_AUTHORITY.getByName('mcp-project-grants');
    await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.bootstrap({
      id: 'project-a', name: 'Project A', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a',
    }));
    const enabled = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putMcpGrant({
      connectionId: 'local-stdio', enabled: true, projectSpaceEnabled: true, workspacesEnabled: false, expectedRevision: 0, createdBy: 'machine-a',
    }));
    expect(enabled).toMatchObject({ projectSpaceEnabled: true, workspacesEnabled: false });
    const disabled = await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.putMcpGrant({
      connectionId: 'local-stdio', enabled: false, projectSpaceEnabled: false, workspacesEnabled: false, expectedRevision: enabled.revision, createdBy: 'machine-b',
    }));
    expect(disabled.enabled).toBe(false);
    expect(await runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.listMcpGrants())).toHaveLength(1);
    await expect(runInDurableObject(stub, (authority: ProjectAuthorityDO) => authority.deleteMcpGrant(
      'local-stdio',
      enabled.revision,
    ))).rejects.toBeInstanceOf(ProjectMcpGrantRevisionConflictError);
  });

  it('gives a project from before people could turn their own plugins on a place for that, and keeps what it had on', async () => {
    const stub = mcpEnv.PROJECT_AUTHORITY.getByName('mcp-own-grants');
    const own = { id: 'tracker', principalId: 'p-mina', scope: 'personal' } as const;
    const read = await runInDurableObject(stub, async (authority: ProjectAuthorityDO, state) => {
      authority.bootstrap({ id: 'project-own', name: 'Riverbend Bakery', repositoryReference: null, baseBranch: 'main', createdBy: 'maya' });
      authority.putMcpGrant({ connectionId: 'tracker', enabled: true, projectSpaceEnabled: true, workspacesEnabled: false, expectedRevision: 0, createdBy: 'maya' });
      state.storage.sql.exec('DROP TABLE own_mcp_grants');
      const reopened = new ProjectAuthorityDO(state, mcpEnv);
      await state.blockConcurrencyWhile(async () => {});
      const decides = () => { const grant = connectionGrant(reopened.connectionGrants(['p-mina', 'p-sam']), own); return [grant?.projectSpaceEnabled, grant?.workspacesEnabled, grant?.revision]; };
      const before = decides();
      const set = reopened.putOwnMcpGrant({ principalId: 'p-mina', connectionId: 'tracker', projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 1 });
      return {
        before, set, after: decides(), project: reopened.listMcpGrants(), sams: connectionGrant(reopened.connectionGrants(['p-mina', 'p-sam']), { ...own, principalId: 'p-sam' })?.projectSpaceEnabled,
        machine: reopened.machineMcpGrants().map(({ connectionId, projectSpaceEnabled, workspacesEnabled }) => ({ connectionId, projectSpaceEnabled, workspacesEnabled })),
      };
    });
    // Until they set it, a person's own follows the project's grant of the same id, as before.
    expect(read.before).toEqual([true, false, 1]);
    expect(read.set).toMatchObject({ connectionId: 'tracker', createdBy: 'p-mina', enabled: true, revision: 2 });
    expect(read.after).toEqual([false, true, 2]);
    expect(read.project).toMatchObject([{ connectionId: 'tracker', projectSpaceEnabled: true, workspacesEnabled: false, revision: 1 }]);
    expect(read.sams).toBe(true);
    // A machine looks a grant up by its connection alone, so it reads one, on wherever anyone has it on.
    expect(read.machine).toEqual([{ connectionId: 'tracker', projectSpaceEnabled: true, workspacesEnabled: true }]);
  });
});
