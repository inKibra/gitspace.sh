// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComposioSetupRpcView, ComposioToolPolicy, McpConnectionDraft, McpConnectionRpcView, ProjectMcpGrantRpcView } from '@gitspace/protocol/mcp-contract';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { SettingsMachineView } from './props.js';
import { commandWords } from './plugin-flows.js';
import { PluginsSettings } from './plugins.js';

const rpc = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), remove: vi.fn(), setEnabled: vi.fn(), signIn: vi.fn(), test: vi.fn(), grants: vi.fn(), own: vi.fn(), put: vi.fn(), discover: vi.fn(),
  setup: vi.fn(), catalog: vi.fn(), authorize: vi.fn(), tools: vi.fn(), updateTools: vi.fn(), disconnect: vi.fn(), assistant: vi.fn(), setAssistant: vi.fn(),
  disconnectApps: vi.fn(),
}));
vi.mock('../rpc-client.js', () => ({ rpcClient: { people: { disconnectApps: rpc.disconnectApps }, mcp: {
  discover: rpc.discover, connections: { list: rpc.list, create: rpc.create, delete: rpc.remove, setEnabled: rpc.setEnabled, signIn: rpc.signIn, test: rpc.test }, grants: { list: rpc.grants, own: rpc.own, put: rpc.put },
  assistant: { get: rpc.assistant, set: rpc.setAssistant },
  composio: { setup: { get: rpc.setup }, catalog: rpc.catalog, authorize: rpc.authorize, tools: rpc.tools, updateTools: rpc.updateTools, disconnect: rpc.disconnect },
} } }));
const session = vi.hoisted(() => ({ led: ['riverbend'] }));
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => null,
  useAccountDirectorySnapshot: () => ({ value: { projects: ['riverbend', 'storefront'].map((id) => ({ id, name: id, viewerRole: { id: 'role', name: 'Role', allowed: session.led.includes(id) ? ['connections.edit'] : [] } })) } }),
}));

const ok = <T,>(value: T) => ({ status: 'ok' as const, value });
const refused = (error: Error) => ({ status: 'error' as const, error });
const stamp = new Date('2026-12-20T09:00:00Z');
const plugin = (scope: 'team' | 'personal', id: string, label: string, more: Partial<McpConnectionRpcView> = {}): McpConnectionRpcView => ({
  principalId: scope === 'team' ? 'maya' : 'mina', scope, id, label, enabled: true, target: { kind: 'workspace' }, timeoutMs: 30_000, status: 'ready', statusMessage: null, statusCheckedAt: null, serverFingerprint: null, serverVersion: null, revision: 1, createdAt: stamp, updatedAt: stamp,
  transport: { type: 'composio', toolkit: label.toLowerCase(), connectedAccountId: `account-${id}`, toolPolicy: { groups: { readOnly: true, write: true, destructive: false }, allow: [], deny: [] } }, ...more,
});
const tracker = plugin('team', 'error-tracker', 'Error tracker', { transport: { type: 'http', url: 'https://mcp.riverbend.test', headers: [{ name: 'Authorization', secret: { source: 'project', name: 'TRACKER_API_KEY' } }] } });
const printer = plugin('team', 'label-printer', 'Label printer', { target: { kind: 'machine', machineId: 'shop-mini' }, transport: { type: 'stdio', command: 'bunx', args: ['label-printer@1.2.0'], cwd: null, environment: [] } });
const computer = (id: string, label: string, state: SettingsMachineView['state'], owner?: string): SettingsMachineView => ({ id, label, state, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null, ...(owner === undefined ? {} : { owner }) });

/** The account behind the page: it refuses a revision that isn't the current one, as the server does. */
let connections: McpConnectionRpcView[];
let grants: Map<string, ProjectMcpGrantRpcView>;
const grantKey = (scope: string, projectId: string, id: string) => `${scope}/${projectId}/${id}`;
const grant = (scope: 'team' | 'personal', projectId: string, connectionId: string, more: Partial<ProjectMcpGrantRpcView> = {}) => {
  grants.set(grantKey(scope, projectId, connectionId), { projectId, connectionId, enabled: true, projectSpaceEnabled: true, workspacesEnabled: true, revision: 1, createdBy: 'maya', createdAt: stamp, updatedAt: stamp, ...more });
};
const conflict = (resource: string, expected: number, actual: number) => refused(rpcErrors.mcpRevisionConflict({ resource, expected, actual }));
const change = (input: { scope: string; connectionId: string; expectedRevision: number }, next: (now: McpConnectionRpcView) => McpConnectionRpcView) => {
  const now = connections.find(({ scope, id }) => scope === input.scope && id === input.connectionId);
  if (!now || now.revision !== input.expectedRevision) return conflict(input.connectionId, input.expectedRevision, now?.revision ?? 0);
  const saved = { ...next(now), revision: now.revision + 1 };
  connections = connections.map((entry) => entry === now ? saved : entry);
  return ok(saved);
};

let root: Root;
let container: HTMLDivElement;
const opened = { location: { href: '' }, close: vi.fn() };
/** The viewer's own plugins their assistant doesn't use. */
let kept: string[];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  for (const mock of Object.values(rpc)) mock.mockReset();
  opened.location.href = '';
  opened.close.mockReset();
  vi.stubGlobal('open', vi.fn(() => opened));
  session.led = ['riverbend'];
  connections = [plugin('team', 'github', 'GitHub'), tracker, printer, plugin('personal', 'linear', 'Linear')];
  grants = new Map();
  grant('team', 'riverbend', 'github');
  const setup: ComposioSetupRpcView = { configured: true, source: 'account', updatedAt: stamp };
  rpc.setup.mockResolvedValue(ok(setup));
  rpc.catalog.mockResolvedValue(ok({ configured: true, toolkits: [{ slug: 'github', name: 'GitHub', description: 'Issues, pull requests, checks.', logoUrl: null, toolsCount: 3 }, { slug: 'notion', name: 'Notion', description: 'Pages and databases.', logoUrl: null, toolsCount: 4 }] }));
  rpc.list.mockImplementation(async () => ok(connections));
  rpc.grants.mockImplementation(async ({ projectId }: { projectId: string }) => ok([...grants].filter(([key]) => key.startsWith(`team/${projectId}/`)).map(([, value]) => value)));
  rpc.own.mockImplementation(async ({ projectId }: { projectId: string }) => ok([...grants].filter(([key]) => key.startsWith(`personal/${projectId}/`)).map(([, value]) => value)));
  kept = [];
  rpc.assistant.mockImplementation(async () => ok({ kept }));
  rpc.setAssistant.mockImplementation(async ({ connectionId, on }: { connectionId: string; on: boolean }) => {
    kept = on ? kept.filter((id) => id !== connectionId) : [...kept, connectionId];
    return ok({ kept });
  });
  rpc.put.mockImplementation(async (input: { scope: 'team' | 'personal'; projectId: string; connectionId: string; expectedRevision: number; enabled: boolean; projectSpaceEnabled: boolean; workspacesEnabled: boolean; confirmOffline?: boolean }) => {
    const target = connections.find(({ scope, id }) => scope === input.scope && id === input.connectionId)?.target;
    if (input.enabled && target?.kind === 'machine' && !input.confirmOffline) return refused(rpcErrors.mcpHostOffline({ connectionId: input.connectionId, machineId: target.machineId, reason: 'Unavailable: Shop mini is offline' }));
    const revision = grants.get(grantKey(input.scope, input.projectId, input.connectionId))?.revision ?? 0;
    if (revision !== input.expectedRevision) return conflict(input.connectionId, input.expectedRevision, revision);
    grant(input.scope, input.projectId, input.connectionId, { enabled: input.enabled, projectSpaceEnabled: input.projectSpaceEnabled, workspacesEnabled: input.workspacesEnabled, revision: revision + 1 });
    return ok(grants.get(grantKey(input.scope, input.projectId, input.connectionId)));
  });
  rpc.setEnabled.mockImplementation(async (input: { scope: string; connectionId: string; expectedRevision: number; enabled: boolean }) => change(input, (now) => ({ ...now, enabled: input.enabled })));
  rpc.create.mockImplementation(async ({ scope, connection }: { scope: 'team' | 'personal'; connection: McpConnectionDraft }) => {
    const saved = plugin(scope, connection.id, connection.label, { transport: connection.transport, target: connection.target, status: 'offline' });
    connections = [...connections, saved];
    return ok(saved);
  });
  rpc.authorize.mockImplementation(async ({ scope, toolkit, label }: { scope: 'team' | 'personal'; toolkit: string; label: string }) => {
    const connection = plugin(scope, `new-${toolkit}`, label, { status: 'connecting' });
    connections = [...connections, connection];
    return ok({ connection, redirectUrl: 'https://connect.composio.test/sign-in' });
  });
  rpc.tools.mockResolvedValue(ok([{ slug: 'LIST', name: 'List issues', description: null, readOnly: true, destructive: false }, { slug: 'CREATE', name: 'Create issue', description: null, readOnly: false, destructive: false }, { slug: 'DELETE', name: 'Delete branch', description: null, readOnly: false, destructive: true }]));
  rpc.updateTools.mockImplementation(async (input: { scope: string; connectionId: string; expectedRevision: number; toolPolicy: ComposioToolPolicy }) =>
    change(input, (now) => now.transport.type === 'composio' ? { ...now, transport: { ...now.transport, toolPolicy: input.toolPolicy } } : now));
  for (const remove of [rpc.disconnect, rpc.remove]) remove.mockImplementation(async (input: { scope: string; connectionId: string }) => {
    connections = connections.filter(({ scope, id }) => scope !== input.scope || id !== input.connectionId);
    return ok({ connectionId: input.connectionId, deleted: true });
  });
  window.history.replaceState(null, '', '/settings?page=plugins');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 5; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
async function render(role: AccountRole, whose: 'yours' | 'team', props: Partial<ComponentProps<typeof PluginsSettings>> = {}) {
  await act(() => root.render(<PluginsSettings whose={whose} heading={{ kicker: 'Team', title: 'Plugins', description: 'Apps.' }} projects={[{ id: 'riverbend', name: 'Riverbend Bakery' }, { id: 'storefront', name: 'Storefront' }]}
    machines={[computer('shop-mini', 'Shop mini', 'offline'), computer('build-box', 'Build box', 'online'), computer('minas-laptop', 'Mina’s laptop', 'online', 'mina')]} machineViewer={{ principalId: role === 'owner' ? 'maya' : 'mina', accountRole: role }} deployment={null} {...props} />));
  await settle();
}
const listed = () => [...container.querySelectorAll('[data-item]')].map((row) => row.getAttribute('data-item'));
const row = (key: string) => container.querySelector<HTMLElement>(`[data-item="${key}"]`);
const panel = () => container.querySelector<HTMLElement>('[data-side-panel]');
const dialog = () => document.body.querySelector<HTMLElement>('[data-flow]');
const line = () => container.querySelector('[data-change-line]')?.textContent;
const button = (name: string) => [...document.body.querySelectorAll<HTMLElement>('button, [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
async function press(element: Element | null | undefined) {
  if (!(element instanceof HTMLElement)) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
const click = (name: string) => press(button(name));
/** Picks an option of a menu. `within`: where the menu's button is. */
async function pick(menu: string, option: string, within: ParentNode = document.body) {
  await press(within.querySelector(`[aria-label="${menu}"][role="combobox"], button[aria-label="${menu}"]`));
  await press([...document.body.querySelectorAll('[role="option"]')].find((entry) => entry.textContent === option));
}
async function type(label: string, value: string) {
  const field = [...document.body.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-flow] input, [data-flow] textarea')].find((entry) => entry.getAttribute('aria-label') === label || entry.closest('label')?.textContent?.startsWith(label) || [...entry.labels ?? []].some((name) => name.textContent?.startsWith(label)));
  if (!field) throw new Error(`No field ${label}`);
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(() => { Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })); });
}
const switchFor = (label: string) => [...container.querySelectorAll<HTMLElement>('[role="switch"]')].find((entry) => document.getElementById(entry.getAttribute('aria-labelledby') ?? '')?.textContent === label);

it('a Member sees their own plugins and the team’s that are on in their projects, and turns on only their own', async () => {
  session.led = [];
  await render('member', 'yours');
  expect(listed()).toEqual(['team:github', 'mine:linear']);
  expect(row('mine:linear')?.textContent).toContain('Off');
  await press(row('team:github'));
  expect(panel()?.textContent).toContain('A Lead of a project can turn it on or off there.');
  expect(panel()?.querySelector('[role="combobox"]')).toBeNull();
  expect(button('Remove…')).toBeUndefined();
  expect(button('Turn off everywhere')).toBeUndefined();
  await press(row('mine:linear'));
  await pick('Riverbend Bakery', 'Workspaces only', panel()!);
  expect(rpc.put).toHaveBeenCalledWith({ projectId: 'riverbend', connectionId: 'linear', scope: 'personal', enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0 });
  expect(line()).toContain('Linear is on in Riverbend Bakery, only for workspaces.');
  // Another change since, and Undo still names the current revision.
  await click('Undo');
  expect(rpc.put).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false, expectedRevision: 1 }));
  expect(line()).toContain('Undone.');
});

it('keeps a plugin of the viewer’s own from their personal agent and gives it back, and asks that of no team plugin', async () => {
  await render('member', 'yours');
  await press(row('team:github'));
  expect(panel()?.textContent).not.toContain('Your personal agent');
  await press(row('mine:linear'));
  const use = () => switchFor('Let it use this plugin');
  expect(use()?.getAttribute('aria-checked')).toBe('true');
  await press(use());
  expect(kept).toEqual(['linear']);
  expect(use()?.getAttribute('aria-checked')).toBe('false');
  expect(line()).toContain('Your personal agent no longer uses Linear.');
  await click('Undo');
  expect(kept).toEqual([]);
  expect(use()?.getAttribute('aria-checked')).toBe('true');
});

it('a Lead turns the team’s plugins on and off in their project only, and finds the ones that are off by name', async () => {
  await render('member', 'yours');
  await press(row('team:github'));
  expect([...panel()!.querySelectorAll('[role="combobox"]')].map((menu) => menu.getAttribute('aria-label'))).toEqual(['Riverbend Bakery']);
  await click('Turn on a team plugin… · 2 off');
  expect(dialog()?.textContent).toContain('2 are off in Riverbend Bakery.');
  await click('Turn on Error tracker in Riverbend Bakery');
  expect(rpc.put).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'riverbend', connectionId: 'error-tracker', scope: 'team', enabled: true }));
  await click('Done');
  expect(listed()).toContain('team:error-tracker');
});

it('asks before turning on a plugin whose machine is offline, and turns it on only when told to', async () => {
  await render('owner', 'team');
  expect(row('team:label-printer')?.textContent).toContain('Machine offline');
  await press(row('team:label-printer'));
  await pick('Riverbend Bakery', 'All agents', panel()!);
  expect(dialog()?.textContent).toContain('Turn on Label printer anyway?');
  expect(dialog()?.textContent).toContain('Shop mini isn’t running.');
  expect(grants.has('team/riverbend/label-printer')).toBe(false);
  await click('Turn on anyway');
  expect(rpc.put).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'label-printer', confirmOffline: true }));
  expect(dialog()).toBeNull();
  expect(line()).toContain('Label printer is on in Riverbend Bakery.');
});

it('turned back on, a plugin is on where it was before and nowhere else, which its panel says by name', async () => {
  const places = () => [...grants].filter(([key]) => key.startsWith('team/')).map(([key, { enabled, projectSpaceEnabled, workspacesEnabled }]) => ({ key, enabled, projectSpaceEnabled, workspacesEnabled }));
  grant('team', 'riverbend', 'error-tracker', { projectSpaceEnabled: false });
  grant('team', 'storefront', 'github');
  const before = places();
  await render('owner', 'team');
  for (const [key, says] of [
    ['team:github', 'Turning it on puts it back in Riverbend Bakery and Storefront.'], ['team:error-tracker', 'Turning it on puts it back in Riverbend Bakery.'],
    ['team:label-printer', 'It was on in no project, so it stays on nowhere until you pick one.'],
  ] as const) {
    await press(row(key));
    await click('Turn off everywhere');
    expect(panel()?.textContent, key).toContain(says);
    await press([...panel()!.querySelectorAll('button')].find((entry) => entry.textContent === 'Turn on'));
  }
  expect(line()).toContain('Label printer is on nowhere until you pick a project.');
  expect(rpc.setEnabled).toHaveBeenCalledTimes(6);
  expect(rpc.put).not.toHaveBeenCalled();
  expect(places()).toEqual(before);
});

it('turns a plugin off everywhere and back on, whatever carries it, and removes one only after asking', async () => {
  await render('owner', 'team');
  await press(row('team:github'));
  await click('Turn off everywhere');
  expect(rpc.setEnabled).toHaveBeenLastCalledWith({ scope: 'team', connectionId: 'github', expectedRevision: 1, enabled: false });
  expect(row('team:github')?.textContent).toContain('Off everywhere');
  expect(panel()?.textContent).toContain('Turning it on puts it back in Riverbend Bakery.');
  await press([...panel()!.querySelectorAll('button')].find((entry) => entry.textContent === 'Turn on'));
  expect(rpc.setEnabled).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 2, enabled: true }));
  await click('Remove…');
  expect(dialog()?.textContent).toContain('Agents in Riverbend Bakery lose it at once.');
  expect(rpc.disconnect).not.toHaveBeenCalled();
  await click('Remove plugin');
  expect(rpc.disconnect).toHaveBeenCalledWith({ scope: 'team', connectionId: 'github', expectedRevision: 3 });
  expect(listed()).not.toContain('team:github');
});

it('shows what someone else changed meanwhile instead of overwriting it', async () => {
  await render('owner', 'team');
  await press(row('team:github'));
  grant('team', 'riverbend', 'github', { workspacesEnabled: false, revision: 7 });
  await pick('Riverbend Bakery', 'Off', panel()!);
  expect(line()).toContain('Someone changed it meanwhile.');
  expect(grants.get('team/riverbend/github')?.enabled).toBe(true);
  expect(panel()?.querySelector('[aria-label="Riverbend Bakery"]')?.textContent).toContain('Project agent only');
});

it('connects an app with Destructive off until it is turned on, in the window the click opened, and turns it on where chosen', async () => {
  await render('member', 'yours');
  await click('Connect a plugin');
  await click('An app…');
  await click('Connect Notion');
  expect(dialog()?.textContent).toContain('With none chosen it is connected, and off until you turn it on.');
  await press([...dialog()!.querySelectorAll('[role="group"][aria-label="On in"] button')].find((chip) => chip.textContent === 'Storefront'));
  await click('Sign in to Notion');
  expect(window.open).toHaveBeenCalledBefore(rpc.authorize);
  expect(rpc.authorize).toHaveBeenCalledWith({ scope: 'personal', toolkit: 'notion', label: 'Notion', groups: { readOnly: true, write: true, destructive: false } });
  expect(rpc.put).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'storefront', connectionId: 'new-notion', scope: 'personal', enabled: true }));
  expect(opened.location.href).toBe('https://connect.composio.test/sign-in');
  expect(panel()?.textContent).toContain('Waiting for Notion.');
  // The window says when it is done.
  connections = connections.map((entry) => entry.id === 'new-notion' ? { ...entry, status: 'ready', revision: 2 } : entry);
  await act(() => { window.dispatchEvent(new MessageEvent('message', { origin: 'https://elsewhere.test', data: { type: 'gitspace:composio-connected' } })); });
  await settle();
  expect(panel()?.textContent).toContain('Waiting for Notion.');
  await act(() => { window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, data: { type: 'gitspace:composio-connected' } })); });
  await settle();
  expect(panel()?.textContent).not.toContain('Waiting for Notion.');
});

it('closes the window it opened when the app can’t be connected, and says why', async () => {
  rpc.authorize.mockResolvedValue(refused(rpcErrors.operationFailed({ operation: 'authorize', message: 'Composio did not answer' })));
  await render('owner', 'team');
  await click('Connect a plugin');
  await click('An app…');
  await click('Connect Notion');
  await click('Sign in to Notion');
  expect(opened.close).toHaveBeenCalled();
  expect(dialog()?.textContent).toContain('Composio did not answer');
});

it('sends a registered client’s secret apart from the server it is saved with', async () => {
  await render('owner', 'team');
  await click('Connect a plugin');
  await click('MCP server…');
  await click('Connect server');
  expect(dialog()?.textContent).toContain('Give it a name.');
  await type('Name', 'Riverbend’s ledger');
  await click('Connect server');
  expect(dialog()?.textContent).toContain('Enter its address, starting with https://.');
  await type('Address', 'https://ledger.riverbend.test/mcp');
  await pick('Sign-in', 'Client registered in advance', dialog()!);
  await click('Connect server');
  expect(dialog()?.textContent).toContain('Give the client ID.');
  await type('Client ID', 'riverbend-client');
  await type('Client secret', 'made-up-secret');
  await click('Connect server');
  expect(rpc.create).toHaveBeenCalledWith({
    scope: 'team', clientSecret: 'made-up-secret',
    connection: { id: 'riverbends-ledger', label: 'Riverbend’s ledger', enabled: true, target: { kind: 'workspace' }, timeoutMs: 30_000, transport: { type: 'http', url: 'https://ledger.riverbend.test/mcp', headers: [], signIn: { method: 'preregistered', clientId: 'riverbend-client', hasSecret: true } } },
  });
  expect(window.location.search).toContain(encodeURIComponent('team:riverbends-ledger'));
});

it('saves a command with its arguments and the secrets it gets, and refuses one without an exact version', async () => {
  await render('owner', 'team');
  await click('Connect a plugin');
  await click('MCP server…');
  await type('Name', 'Postgres');
  await pick('How agents reach it', 'A command each workspace runs (stdio)', dialog()!);
  await type('Command', 'bunx postgres-mcp');
  await click('Connect server');
  expect(dialog()?.textContent).toContain('a bunx or npx package with an exact version');
  expect(rpc.create).not.toHaveBeenCalled();
  await type('Command', 'bunx postgres-mcp@1.4.2 --title "Oven Ops"');
  await click('More: secrets, where it runs, timeout');
  await type('Secrets it gets', 'DATABASE_URL');
  await click('Connect server');
  expect(dialog()?.textContent).toContain('DATABASE_URL: write VARIABLE=SECRET_NAME.');
  await type('Secrets it gets', 'DATABASE_URL=STAGING_DATABASE_URL');
  await click('Connect server');
  expect(rpc.create.mock.calls[0]?.[0].connection.transport).toEqual({ type: 'stdio', command: 'bunx', args: ['postgres-mcp@1.4.2', '--title', 'Oven Ops'], cwd: null, environment: [{ name: 'DATABASE_URL', secret: { source: 'project', name: 'STAGING_DATABASE_URL' } }] });
  expect(commandWords('/opt/tools/run --name \'Sam’s oven\'')).toEqual(['/opt/tools/run', '--name', 'Sam’s oven']);
});

it('connects a server on the viewer’s own computer only once a test there started it', async () => {
  rpc.test.mockResolvedValueOnce(refused(rpcErrors.operationFailed({ operation: 'test', message: 'The command exited with code 1' })));
  rpc.test.mockResolvedValueOnce(ok({ tools: [{ name: 'query', description: null }, { name: 'explain', description: null }] }));
  await render('member', 'yours');
  await click('Connect a plugin');
  await click('MCP server on a computer…');
  expect([...dialog()!.querySelectorAll('[role="radio"]')].map((card) => card.getAttribute('data-choice'))).toEqual(['minas-laptop']);
  await click('Next');
  await type('Name', 'Simulator');
  await type('Command', 'npx simulator-mcp@2.0.1');
  await click('Start and test');
  expect(dialog()?.textContent).toContain('The command exited with code 1');
  await click('Start and test');
  expect(dialog()?.textContent).toContain('It started on Mina’s laptop, and lists 2 tools.');
  expect(rpc.create).not.toHaveBeenCalled();
  await click('Next');
  await click('Connect server');
  expect(rpc.create).toHaveBeenCalledWith({ scope: 'personal', connection: expect.objectContaining({ id: 'simulator', target: { kind: 'machine', machineId: 'minas-laptop' } }) });
});

it('saves each kind of tool at once, keeps a single tool’s exception, and reads only for whoever doesn’t manage it', async () => {
  await render('owner', 'team');
  await press(row('team:github'));
  expect(row('team:github')?.textContent).toContain('Can read and change');
  await click('Show all 3 tools');
  await press(switchFor('Delete branch'));
  expect(rpc.updateTools).toHaveBeenLastCalledWith({ scope: 'team', connectionId: 'github', expectedRevision: 1, toolPolicy: { groups: { readOnly: true, write: true, destructive: false }, allow: ['DELETE'], deny: [] } });
  expect(panel()?.textContent).toContain('Deletes things. 1 of 1 allowed');
  await press(switchFor('Write'));
  expect(rpc.updateTools).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 2, toolPolicy: { groups: { readOnly: true, write: false, destructive: false }, allow: ['DELETE'], deny: [] } }));
  await click('Undo');
  expect(rpc.updateTools).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 3, toolPolicy: { groups: { readOnly: true, write: true, destructive: false }, allow: ['DELETE'], deny: [] } }));
  await act(() => root.render(null));
  await render('member', 'yours');
  await press(switchFor('Write'));
  expect(rpc.updateTools).toHaveBeenCalledTimes(3);
});

it('says who can sign in to a plugin that needs it, and asks for the team’s account', async () => {
  connections = connections.map((entry) => entry.id === 'github' ? { ...entry, status: 'expired' } : entry);
  await render('member', 'yours');
  expect(row('team:github')?.textContent).toContain('Signed out');
  await press(row('team:github'));
  expect(panel()?.textContent).toContain('until an Owner or Admin signs in for the team');
  expect(button('Sign in to GitHub again…')).toBeUndefined();
  await act(() => root.render(null));
  await render('owner', 'team');
  expect(panel()?.textContent).toContain('Sign in with the account the whole team’s agents should use, not your own.');
  expect(button('Sign in to GitHub again…')).toBeDefined();
});

it('with a project picked, shows what is on there first and what is off under it', async () => {
  window.history.replaceState(null, '', '/settings?page=plugins&for=riverbend');
  await render('owner', 'team');
  expect(listed()).toEqual(['team:github', 'team:error-tracker', 'team:label-printer']);
  expect(container.querySelector('[data-list-group]')?.textContent).toBe('Off in Riverbend Bakery');
});

it('names each plugin’s tools for a project, and says which one did not answer', async () => {
  grant('team', 'riverbend', 'error-tracker');
  grant('team', 'riverbend', 'label-printer', { projectSpaceEnabled: false });
  rpc.discover.mockImplementation(async ({ connectionId }: { connectionId: string }) => connectionId === 'github' ? ok([{ ompToolName: 'mcp__github__list_issues' }]) : refused(rpcErrors.operationFailed({ operation: 'discover', message: 'It did not answer in 30 seconds' })));
  await render('owner', 'team');
  await click('See which tools agents get');
  await click('Look now');
  expect(dialog()?.textContent).toContain('mcp__github__list_issues');
  expect(dialog()?.textContent).toContain('It did not answer in 30 seconds');
  expect(dialog()?.textContent).toContain('On for workspaces only, so not asked here: Label printer.');
});

it('says Composio has no key, and only Owners and Admins can set one', async () => {
  rpc.setup.mockResolvedValue(ok({ configured: false, source: null, updatedAt: null }));
  await render('member', 'yours');
  await click('Connect a plugin');
  await click('An app…');
  expect(dialog()?.textContent).toContain('Owners and Admins can set it up.');
  expect(button('Set up Composio…')).toBeUndefined();
  await act(() => root.render(null));
  await render('owner', 'team');
  expect(row('team:github')?.textContent).toContain('No Composio key');
  await click('Set up Composio…');
  expect(dialog()?.textContent).toContain('It can’t be viewed after saving.');
});

it('disconnects a Member’s own plugins or everybody’s, and shows which ask to be signed in to again', async () => {
  rpc.disconnectApps.mockImplementation(async ({ everyone }: { everyone: boolean }) => {
    connections = connections.map((entry) => entry.transport.type !== 'composio' || (!everyone && entry.scope === 'team') ? entry : { ...entry, status: 'sign-in-required' });
    return ok({ apps: 0, plugins: 1, off: everyone ? ['Error tracker'] : [], failed: [], kept: [] });
  });
  await render('member', 'yours');
  expect(button('Disconnect everybody’s…')).toBeUndefined();
  await click('Disconnect all of mine…');
  await click('Disconnect all of mine');
  expect(rpc.disconnectApps).toHaveBeenLastCalledWith({ everyone: false, apps: true, plugins: true, bots: false });
  expect(row('mine:linear')?.textContent).toContain('Sign in needed');
  await render('owner', 'team');
  await click('Disconnect everybody’s…');
  await click('Disconnect everybody’s');
  expect(rpc.disconnectApps).toHaveBeenLastCalledWith({ everyone: true, apps: true, plugins: true, bots: true });
  expect(dialog()?.textContent).toContain('Error tracker uses a key and is turned off.');
  expect(row('team:github')?.textContent).toContain('Sign in needed');
});
