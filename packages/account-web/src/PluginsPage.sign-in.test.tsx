// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { McpConnectionDraftInput, McpConnectionScope } from '@gitspace/protocol';
import { PluginsPage } from './PluginsPage.js';
import { Toasts } from './toasts.js';
import type { BrowserPluginsState } from './BrowserPlugins.js';

const noop = async () => undefined;
const browsers: BrowserPluginsState = {
  relay: { cloudWorkspaces: 0, pairings: [], teamManager: false }, settings: {}, loading: false, error: null, refresh: noop, pollStatus: async () => ({ cloudWorkspaces: 0, pairings: [], teamManager: false }), downloadExtension: noop,
  pair: async () => { throw new Error('Not paired in this test'); }, confirm: noop, updateChrome: noop, forget: noop, updateProject: noop,
};

let container: HTMLDivElement;
let root: Root;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // happy-dom has no Web Animations; Base UI's scroll areas ask for them.
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

async function click(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => element.click());
  await act(async () => {});
}
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => entry.textContent?.trim() === text);
const option = (text: string) => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].findLast((entry) => entry.textContent === text);
const byLabel = (label: string) => document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
async function type(label: string, value: string) {
  // Field labels render their text twice (one copy reserves the bold width).
  const input = [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${label}`);
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

type Create = (scope: McpConnectionScope, connection: McpConnectionDraftInput, clientSecret: string | undefined) => Promise<void>;
/** Opens Add custom plugin under `owner` (Team | Yours) with a Streamable HTTP server filled in. */
async function openAddDialog(onCreate: Create, owner: 'Team' | 'Yours' = 'Team') {
  await act(() => root.render(<Toasts><PluginsPage kicker="Crumb & Co"
    projects={[]} connections={[]} teamRefusal={null} grants={[]} machines={[]} browsers={browsers}
    composioCatalog={{ configured: true, toolkits: [] }}
    onAuthorizeComposio={async () => 'https://connect.composio.test'} onReconnectComposio={async () => 'https://connect.composio.test'}
    onSignIn={async () => null} onRefreshComposio={noop} onLoadComposioTools={async () => []} onUpdateComposioTools={noop} onDisconnectComposio={noop}
    onDiscover={async () => []} onRevokeGrant={noop} onCreate={onCreate} onUpdate={noop} onDelete={noop} onSetGrant={noop} onRefresh={noop}
    viewerId="principal-a" onTest={async () => []}
  /></Toasts>));
  await act(async () => {});
  await click([...document.body.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith(owner)));
  await click(button('Custom plugins') ?? [...document.body.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.includes('Custom')));
  await click(button('Add custom plugin'));
  await type('Connection ID', 'riverbend');
  await type('Display label', 'Riverbend');
  await type('MCP URL', 'https://mcp.riverbend.test/mcp');
}

it('creates a plugin with a client registered in advance and hands its secret over separately', async () => {
  const onCreate = vi.fn<Create>(async () => undefined);
  await openAddDialog(onCreate);
  await click(byLabel('OAuth sign-in'));
  await click(option('Client registered in advance'));
  expect(document.body.textContent).toContain('/v1/mcp/oauth/callback as the client’s redirect URL');
  await type('Client ID', 'riverbend-client');
  await type('Client secret', 'riverbend-secret');
  await click(button('Connect custom plugin'));
  expect(onCreate).toHaveBeenCalledOnce();
  const [scope, connection, clientSecret] = onCreate.mock.calls[0]!;
  expect(scope).toBe('team');
  expect(connection.transport).toEqual({ type: 'http', url: 'https://mcp.riverbend.test/mcp', headers: [], signIn: { method: 'preregistered', clientId: 'riverbend-client', hasSecret: true } });
  expect(JSON.stringify(connection)).not.toContain('riverbend-secret');
  expect(clientSecret).toBe('riverbend-secret');
});

it('creates a plugin that signs in with the client metadata document, or registers itself by default', async () => {
  const onCreate = vi.fn<Create>(async () => undefined);
  await openAddDialog(onCreate);
  await click(byLabel('OAuth sign-in'));
  await click(option('Client metadata document'));
  expect(document.body.textContent).toContain('/oauth/mcp-client.json');
  await click(button('Connect custom plugin'));
  expect(onCreate.mock.calls[0]).toEqual(['team', expect.objectContaining({ transport: { type: 'http', url: 'https://mcp.riverbend.test/mcp', headers: [], signIn: { method: 'metadata-document' } } }), undefined]);

  await act(() => root.unmount());
  root = createRoot(container);
  await openAddDialog(onCreate);
  await click(button('Connect custom plugin'));
  expect(onCreate.mock.calls[1]?.[1].transport).toEqual({ type: 'http', url: 'https://mcp.riverbend.test/mcp', headers: [] });
});

it('adds a plugin under Yours as the viewer’s own, and under Team as the team’s', async () => {
  const onCreate = vi.fn<Create>(async () => undefined);
  await openAddDialog(onCreate, 'Yours');
  expect(document.body.textContent).toContain('Connect your own plugin');
  await click(button('Connect custom plugin'));
  expect(onCreate.mock.calls.map(([scope, connection]) => [scope, connection.id])).toEqual([['personal', 'riverbend']]);

  await act(() => root.unmount());
  root = createRoot(container);
  await openAddDialog(onCreate, 'Team');
  expect(document.body.textContent).toContain('Connect team plugin');
  await click(button('Connect custom plugin'));
  expect(onCreate.mock.calls.map(([scope]) => scope)).toEqual(['personal', 'team']);
});

type SetGrant = (projectId: string, connectionId: string, projectSpaceEnabled: boolean, workspacesEnabled: boolean, expectedRevision: number, confirmOffline: boolean) => Promise<void>;
/** The team's Ledger server pinned to ledger-cloud-2 (`state`), opened in Manage plugin, with its project-space switch for Riverbend turned on. */
async function turnOnLedger(state: string, onSetGrant: SetGrant) {
  const now = new Date();
  await act(() => root.render(<Toasts><PluginsPage kicker="Crumb & Co"
    projects={[{ id: 'riverbend', name: 'Riverbend' }]} teamRefusal={null} grants={[]} browsers={browsers} composioCatalog={{ configured: false, toolkits: [] }}
    onSignIn={async () => null} onAuthorizeComposio={async () => ''} onReconnectComposio={async () => ''} onRefreshComposio={noop} onLoadComposioTools={async () => []} onUpdateComposioTools={noop} onDisconnectComposio={noop}
    connections={[{
      principalId: 'principal-a', scope: 'team', id: 'ledger', label: 'Ledger', enabled: true,
      target: { kind: 'machine', machineId: 'machine-b' }, transport: { type: 'stdio', command: '/usr/local/bin/ledger-mcp', args: [], cwd: null, environment: [] }, timeoutMs: 30_000,
      status: 'ready', statusMessage: null, statusCheckedAt: now, serverFingerprint: null, serverVersion: null, revision: 1, createdAt: now, updatedAt: now,
    }]}
    machines={[{ id: 'machine-b', label: 'ledger-cloud-2', state, owner: null, features: [] }]}
    viewerId="principal-a" onTest={async () => []}
    onDiscover={async () => []} onRevokeGrant={noop} onCreate={noop} onUpdate={noop} onDelete={noop} onSetGrant={onSetGrant} onRefresh={noop}
  /></Toasts>));
  await act(async () => {});
  await click(button('Manage plugin'));
  await click(document.body.querySelector<HTMLElement>('[role="dialog"] [role="switch"]'));
}

it('says a server whose machine is offline is unavailable, and turns it on in a project only once the person confirms', async () => {
  const onSetGrant = vi.fn<SetGrant>(async () => undefined);
  await turnOnLedger('offline', onSetGrant);
  expect(document.body.textContent).toContain('Unavailable: ledger-cloud-2 is offline. Turn Ledger on in Riverbend anyway?');
  expect(onSetGrant).not.toHaveBeenCalled();
  await click(button('Turn on anyway'));
  expect(onSetGrant.mock.calls).toEqual([['riverbend', 'ledger', true, false, 0, true]]);
});

it('turns on a server whose machine is online without asking', async () => {
  const onSetGrant = vi.fn<SetGrant>(async () => undefined);
  await turnOnLedger('online', onSetGrant);
  expect(document.body.textContent).not.toContain('Unavailable');
  expect(onSetGrant.mock.calls).toEqual([['riverbend', 'ledger', true, false, 0, false]]);
});
