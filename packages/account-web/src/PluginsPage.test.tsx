import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PluginsPage } from './PluginsPage.js';
import { Toasts } from './toasts.js';
import type { BrowserPluginsState } from './BrowserPlugins.js';
import type { McpConnectionRpcView, McpConnectionScope } from '@gitspace/protocol/mcp-contract';

const noop = async () => undefined;
const browsers: BrowserPluginsState = {
  relay: { cloudWorkspaces: 0, pairings: [], teamManager: false }, settings: {}, loading: false, error: null, refresh: noop, pollStatus: async () => ({ cloudWorkspaces: 0, pairings: [], teamManager: false }), downloadExtension: noop,
  pair: async () => { throw new Error('Not paired in this test'); }, confirm: noop, updateChrome: noop, forget: noop, updateProject: noop,
};
const composioProps = {
  composioCatalog: { configured: true, toolkits: [] },
  onAuthorizeComposio: async () => 'https://connect.composio.dev/test',
  onReconnectComposio: async () => 'https://connect.composio.dev/reconnect',
  onSignIn: async () => null,
  onRefreshComposio: noop,
  onLoadComposioTools: async () => [],
  onUpdateComposioTools: noop,
  onDisconnectComposio: noop,
  teamRefusal: null,
  onDiscover: async () => [],
  onRevokeGrant: noop,
  browsers,
  viewerId: 'principal-a',
  onTest: async () => [],
} as const;

describe('PluginsPage', () => {
  it('renders account connections and their machine targets independently of runtime discovery', () => {
    const now = new Date();
    const html = renderToStaticMarkup(<Toasts><PluginsPage
      projects={[{ id: 'project-a', name: 'GitSpace' }]}
      connections={[{
        principalId: 'principal-a', scope: 'team', id: 'paper', label: 'Paper Desktop', enabled: true,
        target: { kind: 'machine', machineId: 'machine-a' }, transport: { type: 'http', url: 'http://127.0.0.1:29979/mcp', headers: [] }, timeoutMs: 30_000,
        status: 'ready', statusMessage: null, statusCheckedAt: now, serverFingerprint: 'sha256:test', serverVersion: '1.0.0', revision: 1, createdAt: now, updatedAt: now,
      }]}
      grants={[{ projectId: 'project-a', connectionId: 'paper', enabled: true, projectSpaceEnabled: true, workspacesEnabled: true, revision: 1, createdBy: 'machine-a', createdAt: now, updatedAt: now }]}
      machines={[{ id: 'machine-a', label: 'Studio', state: 'online', owner: null, features: [] }]}
      {...composioProps}
      onCreate={noop}
      onUpdate={noop}
      onDelete={noop}
      onSetGrant={noop}
      onRefresh={noop}
    /></Toasts>);
    expect(html).toContain('Paper Desktop');
    expect(html).toContain('Studio');
    expect(html).toContain('ready');
    expect(html).toContain('Manage plugin');
    expect(html).not.toContain('header-secret-value');
  });


  it('renders connected and available Composio plugins as plugins', () => {
    const now = new Date();
    const html = renderToStaticMarkup(<Toasts><PluginsPage
      {...composioProps}
      composioCatalog={{ configured: true, toolkits: [{ slug: 'github', name: 'GitHub', description: 'Manage GitHub work', logoUrl: null, toolsCount: 42 }] }}
      projects={[{ id: 'project-a', name: 'GitSpace' }]}
      connections={[{
        principalId: 'principal-a', scope: 'team', id: 'composio-github-a', label: 'Work GitHub', enabled: true,
        target: { kind: 'cloud' }, transport: { type: 'composio', toolkit: 'github', connectedAccountId: 'ca_test', toolPolicy: { groups: { readOnly: false, write: false, destructive: false }, allow: ['GITHUB_SEARCH_ISSUES'], deny: [] } }, timeoutMs: 30_000,
        status: 'ready', statusMessage: null, statusCheckedAt: now, serverFingerprint: null, serverVersion: null, revision: 2, createdAt: now, updatedAt: now,
      }]}
      grants={[]}
      machines={[]}
      onCreate={noop}
      onUpdate={noop}
      onDelete={noop}
      onSetGrant={noop}
      onRefresh={noop}
    /></Toasts>);
    expect(html).toContain('Work GitHub');
    expect(html).toContain('All tools denied · 1 exception');
    expect(html).toContain('Manage plugin');
    expect(html).toContain('GitHub');
    expect(html).not.toContain('Integration');
    expect(html).not.toContain('>Reconnect<');
  });

  it('offers Reconnect on an expired Composio plugin and says why', () => {
    const now = new Date();
    const html = renderToStaticMarkup(<Toasts><PluginsPage
      {...composioProps}
      projects={[]}
      connections={[{
        principalId: 'principal-a', scope: 'team', id: 'composio-gmail-a', label: 'Work Gmail', enabled: true,
        target: { kind: 'cloud' }, transport: { type: 'composio', toolkit: 'gmail', connectedAccountId: 'ca_old', toolPolicy: { groups: { readOnly: true, write: true, destructive: true }, allow: [], deny: [] } }, timeoutMs: 30_000,
        status: 'expired', statusMessage: 'Composio account is expired', statusCheckedAt: now, serverFingerprint: null, serverVersion: null, revision: 3, createdAt: now, updatedAt: now,
      }]}
      grants={[]}
      machines={[]}
      onCreate={noop}
      onUpdate={noop}
      onDelete={noop}
      onSetGrant={noop}
      onRefresh={noop}
    /></Toasts>);
    expect(html).toContain('expired');
    expect(html).toContain('Composio account is expired');
    expect(html).toContain('>Reconnect<');
  });

  it('opens on the team’s plugins, read only to someone who can’t manage them, with their own counted under Yours', () => {
    const now = new Date();
    const plugin = (scope: McpConnectionScope, id: string, label: string): McpConnectionRpcView => ({
      principalId: scope === 'team' ? 'account-a' : 'p-maya', scope, id, label, enabled: true,
      target: { kind: 'cloud' }, transport: { type: 'composio', toolkit: 'linear', connectedAccountId: `ca_${id}`, toolPolicy: { groups: { readOnly: true, write: true, destructive: true }, allow: [], deny: [] } }, timeoutMs: 30_000,
      status: 'expired', statusMessage: null, statusCheckedAt: now, serverFingerprint: null, serverVersion: null, revision: 1, createdAt: now, updatedAt: now,
    });
    const html = renderToStaticMarkup(<Toasts><PluginsPage
      {...composioProps}
      teamRefusal="Your account role (Member) can't manage team plugins and skills"
      composioCatalog={{ configured: true, toolkits: [{ slug: 'linear', name: 'Linear', description: null, logoUrl: null, toolsCount: 12 }] }}
      projects={[{ id: 'crumb', name: 'Crumb' }]}
      connections={[plugin('team', 'ledger-linear', 'Ledger Linear'), plugin('personal', 'maya-linear', 'Maya’s Linear')]}
      grants={[]} machines={[]} onCreate={noop} onUpdate={noop} onDelete={noop} onSetGrant={noop} onRefresh={noop}
    /></Toasts>);
    expect(html).toContain('Team · 1');
    expect(html).toContain('Yours · 1');
    expect(html).toContain('Ledger Linear');
    expect(html).not.toContain('Maya’s Linear');
    expect(html).toContain('Owners and Admins add and change the team’s plugins');
    expect(html).toContain('Manage plugin');
    for (const change of ['>Reconnect<', 'Disconnect Ledger Linear', '>Connect plugin<']) expect(html).not.toContain(change);
  });

  it('reads a server pinned to an offline machine as unavailable, with the reason', () => {
    const now = new Date();
    const html = renderToStaticMarkup(<Toasts><PluginsPage
      {...composioProps}
      projects={[{ id: 'riverbend', name: 'Riverbend' }]}
      connections={[{
        principalId: 'principal-a', scope: 'team', id: 'ledger', label: 'Ledger', enabled: true,
        target: { kind: 'machine', machineId: 'machine-b' }, transport: { type: 'stdio', command: '/usr/local/bin/ledger-mcp', args: [], cwd: null, environment: [] }, timeoutMs: 30_000,
        status: 'ready', statusMessage: null, statusCheckedAt: now, serverFingerprint: null, serverVersion: null, revision: 1, createdAt: now, updatedAt: now,
      }]}
      grants={[]} machines={[{ id: 'machine-b', label: 'ledger-cloud-2', state: 'offline', owner: null, features: [] }]} onCreate={noop} onUpdate={noop} onDelete={noop} onSetGrant={noop} onRefresh={noop}
    /></Toasts>);
    expect(html).toContain('Unavailable: ledger-cloud-2 is offline');
  });
});
