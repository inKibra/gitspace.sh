// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import type { McpConnectionView } from '@gitspace/protocol/mcp-access';
import { sliceCeiling } from '@gitspace/protocol/mcp-slice';
import { DEFAULT_PROJECT_ROLES, type AccountRole } from '@gitspace/protocol/teams';
import type { McpAccessDraft, McpAccessValue } from '../mcp-access.js';
import type { StepUp } from '../passkeys.js';
import { McpClientsPage } from './mcp-clients.js';
import { button, dialog, line, offers, pick, picked, press, refused, switchOf, type, usePageTests } from './page-test-kit.js';

const rpc = vi.hoisted(() => ({ connections: vi.fn(), assistant: vi.fn(), disconnect: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { mcp: { connections: { list: rpc.connections }, assistant: { get: rpc.assistant } }, people: { disconnectApps: rpc.disconnect } } }));

const stepUps = vi.hoisted(() => ({ passkeyAvailable: true, requested: new Array<StepUpAction>() }));
vi.mock('../passkeys.js', () => ({
  PasskeyError: class extends Error {},
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return {
      action, required: true, passkeyAvailable: stepUps.passkeyAvailable, expiresAt: Date.now() + 120_000,
      withPasskey: async () => `${action.purpose}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}`,
    };
  },
}));
const session = vi.hoisted(() => {
  const state: { role: AccountRole } = { role: 'member' };
  return state;
});
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'maya', accountRole: session.role, owner: { principalId: 'sam', name: 'Sam' } }) }));

const none: McpAccessValue = { revision: 3, endpoint: 'https://crumb.gitspace.sh/mcp', connections: [] };
const client = (connectionId: string, label: string, extra: Partial<McpConnectionView> = {}): McpConnectionView => ({ connectionId, label, kind: 'token', clientId: null, active: true, deviceId: `d-${connectionId}`, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], expiresAt: null, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', oauth: null, way: null, ...extra });
const plugin = (id: string, label: string, scope: 'personal' | 'team') => ({ id, label, scope, enabled: true, target: { kind: 'cloud' }, transport: { type: 'streamable-http' } });
const EVERY_GROUP = { work: 'change', review: 'change', browser: 'change', automations: 'change', environment: 'change', machines: 'change', mail: 'change', people: 'change', settings: 'change' };
const calls = { create: vi.fn<(draft: McpAccessDraft) => Promise<McpAccessValue>>(), regrant: vi.fn<(draft: McpAccessDraft) => Promise<McpAccessValue>>(), rotate: vi.fn<(id: string) => Promise<McpAccessValue>>(), disable: vi.fn<(id: string) => Promise<McpAccessValue>>(), status: vi.fn<() => Promise<McpAccessValue>>() };

const { show } = usePageTests('/settings?page=mcp');
beforeEach(() => {
  for (const mock of Object.values(calls)) mock.mockReset();
  stepUps.passkeyAvailable = true;
  stepUps.requested = [];
  session.role = 'member';
  rpc.disconnect.mockReset();
  rpc.connections.mockReset().mockResolvedValue({ status: 'ok', value: [plugin('p-linear', 'Linear', 'personal'), plugin('p-calendar', 'Google Calendar', 'team')] });
  rpc.assistant.mockReset().mockResolvedValue({ status: 'ok', value: { kept: [] } });
});
async function open(value: McpAccessValue, may: { manage?: boolean; create?: boolean } = {}) {
  calls.status.mockResolvedValue(value);
  await show(<McpClientsPage heading={{ kicker: 'You', title: 'MCP clients' }} projects={[]} canManageMcp={may.manage ?? true} canCreateMcp={may.create ?? true} onMcpStatus={calls.status}
    onMcpCreate={(_revision, draft) => calls.create(draft)} onMcpRotate={(_revision, id) => calls.rotate(id)} onMcpDisable={(_revision, id) => calls.disable(id)} onMcpRegrant={(_revision, _id, draft) => calls.regrant(draft)} />);
}
const row = (id: string) => press(document.body.querySelector(`[data-item="${id}"]`));
async function startToken() {
  await press(button('Connect a client…'));
  await press(document.body.querySelector('[data-choice="token"]'));
  await press(button('Next'));
  await type(document.body.querySelector('input[placeholder="Studio screen"]'), 'Bench');
}
async function showStrong() {
  await press(button('More, each with your passkey'));
}

it('keeps what a connection from before the choice has unless it is changed; less saves without a passkey and keeps its end; more asks for one', async () => {
  const expiresAt = Date.now() + 7 * 86_400_000;
  const value = { ...none, connections: [client('c-1', 'Desk', { expiresAt })] };
  calls.regrant.mockResolvedValue(value);
  await open(value);
  expect(document.body.querySelector('[data-item="c-1"]')?.textContent).toContain('Every tool it may use: Read, Write');
  await row('c-1');
  await press(button('Edit access…'));
  expect(['Workspaces and agents', 'Settings and spending', 'Linear'].map(picked)).toEqual(['Look and change', 'Look and change', 'Off']);
  expect(dialog()?.querySelector('[data-lacking]')?.textContent).toContain('Not allowed so far: Talk to agents and Fleet.');
  await press(button('Save'));
  expect(stepUps.requested).toEqual([]);
  expect(calls.regrant).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: 'Desk', scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], stepUp: null, way: { kind: 'tools', groups: EVERY_GROUP, plugins: {} } }));
  const kept = calls.regrant.mock.calls[0]?.[0].ttlMs ?? 0;
  expect(Date.now() + kept).toBeLessThanOrEqual(expiresAt);
  expect(Date.now() + kept).toBeGreaterThan(expiresAt - 5 * 60_000);
  await press(button('Edit access…'));
  await press(button('Look only'));
  await pick('Mail', 'Off');
  await press(button('Save'));
  expect(stepUps.requested).toEqual([]);
  expect(calls.regrant).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: ['rpc.read'], way: { kind: 'tools', groups: { work: 'look', review: 'look', automations: 'look', environment: 'look', machines: 'look', people: 'look', settings: 'look' }, plugins: { 'p-linear': 'look', 'p-calendar': 'look' } } }));
  await press(button('Edit access…'));
  await showStrong();
  await press(switchOf('Device management'));
  expect(stepUps.requested).toEqual([{ purpose: 'mcp-client.slice', targets: [expect.any(String)] }]);
  await press(button('Give more, with passkey'));
  expect(calls.regrant).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: ['rpc.read', 'rpc.write', 'devices.manage'], inviteId: stepUps.requested[0]?.targets[0], stepUp: 'mcp-client.slice:passkey' }));
  await press(button('Edit access…'));
  await press(button('Allow it too'));
  await press(button('Give more, with passkey'));
  expect(calls.regrant).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control'] }));
});

it('turns the cloud browser on or off only: looking at everything turns it off, and a saved “look” counts as off', async () => {
  const value = { ...none, connections: [client('c-1', 'Desk', { capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], way: { kind: 'tools', groups: { work: 'change', browser: 'look' }, plugins: {} } })] };
  calls.regrant.mockResolvedValue(value);
  await open(value);
  expect(document.body.querySelector('[data-item="c-1"]')?.textContent).not.toContain('A cloud browser');
  await row('c-1');
  await press(button('Edit access…'));
  expect(picked('A cloud browser')).toBe('Off');
  expect((await offers('A cloud browser')).map((option) => option.textContent)).toEqual(['Off', 'On']);
  await press([...document.body.querySelectorAll('[role="option"]')].find((option) => option.textContent === 'On'));
  expect(picked('A cloud browser')).toBe('On');
  await press(button('Look only'));
  expect(picked('A cloud browser')).toBe('Off');
  await pick('A cloud browser', 'On');
  await press(button('Save'));
  expect(calls.regrant).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], way: expect.objectContaining({ groups: expect.objectContaining({ work: 'look', browser: 'change' }) }) }));
});

it('says the way each client works in the list and its panel, and drops a plugin that is gone when it is saved', async () => {
  const value = { ...none, connections: [
    client('c-1', 'Claude', { capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control'], way: { kind: 'agent', plugins: true } }),
    client('c-2', 'Codex', { way: { kind: 'tools', groups: { work: 'look', review: 'change' }, plugins: { 'p-linear': 'change', 'p-gone': 'change' } }, scope: { kind: 'projects', projectIds: ['orchard-1', 'pantry-2'] }, capabilities: ['rpc.read', 'rpc.write', 'operator.decide'] }),
  ], ceiling: sliceCeiling({ accountRole: 'owner', memberships: [{ projectId: 'orchard-1', projectName: 'Orchard', role: DEFAULT_PROJECT_ROLES.lead }, { projectId: 'pantry-2', projectName: 'Pantry', role: DEFAULT_PROJECT_ROLES.lead }] }) };
  calls.regrant.mockResolvedValue(value);
  await open(value);
  expect(document.body.querySelector('[data-item="c-1"]')?.textContent).toContain('Through your personal agent, makes changes, uses your plugins');
  expect(document.body.querySelector('[data-item="c-2"]')?.textContent).toContain('Straight to the tools: Workspaces and agents, Reviews and files');
  await row('c-2');
  const may = document.body.querySelector('section[aria-label="What it may do"]')?.textContent;
  for (const said of ['Workspaces and agentsLook only', 'Reviews and filesLook and change', 'LinearLook and change', 'Decide as you']) expect(may).toContain(said);
  await press(button('Edit access…'));
  // A passkey permission it has is in sight without unfolding, and both its projects stay.
  expect(switchOf('Decide as you')?.getAttribute('aria-checked')).toBe('true');
  await press(button('Save'));
  expect(calls.regrant).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope: { kind: 'projects', projectIds: ['orchard-1', 'pantry-2'] }, capabilities: ['rpc.read', 'rpc.write', 'operator.decide'], stepUp: null, way: { kind: 'tools', groups: { work: 'look', review: 'change' }, plugins: { 'p-linear': 'change' } } }));
});

it('makes a token without a passkey for ordinary permissions, shows it once, and forgets it when closed', async () => {
  calls.create.mockResolvedValue({ ...none, connections: [client('c-2', 'Bench')], token: 'gsmcp_once', connectionId: 'c-2' });
  await open(none);
  await startToken();
  await press(document.body.querySelector('[data-choice="agent"]'));
  await press(switchOf('Use your plugins'));
  await press(button('Make token'));
  expect(stepUps.requested).toEqual([]);
  expect(calls.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: 'Bench', scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control'], ttlMs: null, stepUp: null, way: { kind: 'agent', plugins: false } }));
  expect(dialog()?.textContent).toContain('gsmcp_once');
  await press(button('Done'));
  await row('c-2');
  expect(document.body.innerHTML).not.toContain('gsmcp_once');
});

it('gives a Member only their projects and what their role there allows, each other permission off with the reason', async () => {
  calls.create.mockResolvedValue(none);
  await open({ ...none, ceiling: sliceCeiling({ accountRole: 'member', memberships: [{ projectId: 'orchard-1', projectName: 'Orchard', role: DEFAULT_PROJECT_ROLES.designer }] }) });
  await startToken();
  expect(dialog()?.textContent).toContain("Your team role (Member) can't grant the whole team: pick projects");
  expect(picked('Machines')).toBe('Look only');
  expect(dialog()?.textContent).toContain("Your team role (Member) can't grant fleet.control: only Owners and Admins can");
  expect((await offers('Machines')).map((option) => option.textContent)).toEqual(['Off', 'Look only']);
  await showStrong();
  expect(switchOf('Lifecycle control')?.getAttribute('aria-disabled')).toBe('true');
  expect(switchOf('Decide as you')?.getAttribute('aria-disabled')).not.toBe('true');
  await press(button('Make token'));
  expect(calls.create).toHaveBeenCalledWith(expect.objectContaining({
    scope: { kind: 'project', projectId: 'orchard-1' }, capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], ttlMs: 30 * 86_400_000,
    way: { kind: 'tools', groups: { ...EVERY_GROUP, machines: 'look', people: 'look', settings: 'look' }, plugins: { 'p-linear': 'change', 'p-calendar': 'change' } },
  }));
});

it('asks for a passkey for a powerful permission, or for the recovery key where there is no passkey', async () => {
  calls.create.mockResolvedValue({ ...none, token: 'gsmcp_once', connectionId: 'c-2' });
  await open(none);
  await startToken();
  await showStrong();
  await press(switchOf('Device management'));
  const [action] = stepUps.requested;
  expect(action?.purpose).toBe('mcp-token.create');
  await press(button('Make token with passkey'));
  expect(calls.create).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control', 'devices.manage'], inviteId: action?.targets[0], stepUp: 'mcp-token.create:passkey' }));
  await press(button('Done') ?? button('Cancel'));
  stepUps.passkeyAvailable = false;
  await startToken();
  await showStrong();
  await press(switchOf('Device management'));
  expect(button('Make token with passkey')?.disabled).toBe(true);
  await type(document.body.querySelector('input[placeholder="gsr_…"]'), 'gsr_answer');
  await press(button('Confirm with recovery key'));
  expect(calls.create).toHaveBeenLastCalledWith(expect.objectContaining({ stepUp: 'mcp-token.create:gsr_answer' }));
});

it('replaces a token and revokes a client only after asking, and reads the list again when refused', async () => {
  const value = { ...none, connections: [client('c-1', 'Desk')] };
  calls.rotate.mockResolvedValue({ ...value, token: 'gsmcp_new', connectionId: 'c-1' });
  calls.disable.mockRejectedValueOnce(new Error('The list changed since you read it'));
  await open(value);
  await row('c-1');
  await press(button('Replace token…'));
  expect(calls.rotate).not.toHaveBeenCalled();
  await press(button('Replace token'));
  expect(dialog()?.textContent).toContain('gsmcp_new');
  await press(button('Done'));
  await press(button('Revoke…'));
  await press(button('Revoke'));
  expect(dialog()?.textContent).toContain('The list changed since you read it');
  expect(calls.status).toHaveBeenCalledTimes(2);
  calls.disable.mockResolvedValueOnce(none);
  await press(button('Revoke'));
  expect(calls.disable).toHaveBeenLastCalledWith('c-1');
  expect(line()).toContain('Desk is revoked.');
  expect(document.body.textContent).toContain('No app acts as you yet.');
});

it('disconnects all of a Member’s own, and offers everybody’s only to who manages the team', async () => {
  await open({ ...none, connections: [client('c-1', 'Desk'), client('c-2', 'Claude')] });
  expect(button('Disconnect everybody’s…')).toBeUndefined();
  await press(button('Disconnect all of mine…'));
  expect(dialog()?.textContent).not.toContain('The bots’ too');
  const [apps, plugins] = dialog()?.querySelectorAll('input[type="checkbox"]') ?? [];
  await press(apps);
  await press(plugins);
  expect(button('Disconnect all of mine')?.disabled).toBe(true);
  await press(apps);
  expect(rpc.disconnect).not.toHaveBeenCalled();
  rpc.disconnect.mockResolvedValue({ status: 'ok', value: { apps: 2, plugins: 0, off: [], failed: [], kept: [] } });
  calls.status.mockResolvedValue(none);
  await press(button('Disconnect all of mine'));
  expect(rpc.disconnect).toHaveBeenCalledExactlyOnceWith({ everyone: false, apps: true, plugins: false, bots: false });
  expect(dialog()).toBeNull();
  expect(line()).toBe('Disconnected 2 apps.');
  expect(document.body.textContent).toContain('No app acts as you yet.');
  expect(button('Disconnect all of mine…')).toBeUndefined();
});

it('disconnects everybody’s apps and plugins, the bots’ too, and names what is left until it is closed', async () => {
  session.role = 'admin';
  rpc.disconnect.mockResolvedValue({ status: 'ok', value: { apps: 1, plugins: 3, off: ['Error tracker'], failed: ['Gmail', 'Figma'], kept: ['Maya Park'] } });
  await open(none);
  await press(button('Disconnect everybody’s…'));
  await press(button('Disconnect everybody’s'));
  expect(rpc.disconnect).toHaveBeenCalledExactlyOnceWith({ everyone: true, apps: true, plugins: true, bots: true });
  for (const said of ['Disconnected 1 app and 3 plugins.', 'Error tracker uses a key and is turned off.', 'Composio didn’t answer for Gmail and Figma.', 'What Maya Park connected stays.']) expect(dialog()?.textContent).toContain(said);
  await press(button('Close'));
  expect(dialog()).toBeNull();
});

it('shows a browser that can’t give access what there is, with connecting and editing off; one that can’t manage clients asks for nothing', async () => {
  await open({ ...none, connections: [client('c-1', 'Desk')] }, { create: false });
  await row('c-1');
  for (const name of ['Connect a client…', 'Edit access…']) expect([name, refused(name)]).toEqual([name, 'This browser can’t give access. Use one that you signed in with a passkey or your recovery key.']);
  expect(button('Revoke…')?.disabled).toBe(false);
  calls.status.mockClear();
  await open(none, { manage: false, create: false });
  expect(document.body.textContent).toContain('This browser can’t manage MCP clients.');
  expect(calls.status).not.toHaveBeenCalled();
});
