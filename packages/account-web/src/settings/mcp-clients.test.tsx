// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import type { McpConnectionView } from '@gitspace/protocol/mcp-access';
import { sliceCeiling } from '@gitspace/protocol/mcp-slice';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import type { McpAccessDraft, McpAccessValue } from '../mcp-access.js';
import type { StepUp } from '../passkeys.js';
import { McpClientsPage } from './mcp-clients.js';
import { button, dialog, line, press, refused, switchOf, type, usePageTests } from './page-test-kit.js';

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
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'maya', accountRole: 'member', owner: { principalId: 'sam', name: 'Sam' } }) }));

const none: McpAccessValue = { revision: 3, endpoint: 'https://crumb.gitspace.sh/mcp', connections: [] };
const client = (connectionId: string, label: string, extra: Partial<McpConnectionView> = {}): McpConnectionView => ({ connectionId, label, kind: 'token', clientId: null, active: true, deviceId: `d-${connectionId}`, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], expiresAt: null, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', oauth: null, ...extra });
const calls = { create: vi.fn<(draft: McpAccessDraft) => Promise<McpAccessValue>>(), regrant: vi.fn<(draft: McpAccessDraft) => Promise<McpAccessValue>>(), rotate: vi.fn<(id: string) => Promise<McpAccessValue>>(), disable: vi.fn<(id: string) => Promise<McpAccessValue>>(), status: vi.fn<() => Promise<McpAccessValue>>() };

const { show } = usePageTests('/settings?page=mcp');
beforeEach(() => {
  for (const mock of Object.values(calls)) mock.mockReset();
  stepUps.passkeyAvailable = true;
  stepUps.requested = [];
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

it('changes what a client may do: less saves without a passkey and keeps its end; more asks for one', async () => {
  const expiresAt = Date.now() + 7 * 86_400_000;
  const value = { ...none, connections: [client('c-1', 'Desk', { expiresAt })] };
  calls.regrant.mockResolvedValue(value);
  await open(value);
  await row('c-1');
  await press(button('Edit access…'));
  await press(switchOf('Write'));
  expect(stepUps.requested).toEqual([]);
  await press(button('Save'));
  expect(calls.regrant).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: 'Desk', scope: { kind: 'user' }, capabilities: ['rpc.read'], stepUp: null }));
  const kept = calls.regrant.mock.calls[0]?.[0].ttlMs ?? 0;
  expect(Date.now() + kept).toBeLessThanOrEqual(expiresAt);
  expect(Date.now() + kept).toBeGreaterThan(expiresAt - 5 * 60_000);
  await press(button('Edit access…'));
  await press(switchOf('Device management'));
  expect(stepUps.requested).toEqual([{ purpose: 'mcp-client.slice', targets: [expect.any(String)] }]);
  await press(button('Give more, with passkey'));
  expect(calls.regrant).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: ['rpc.read', 'rpc.write', 'devices.manage'], inviteId: stepUps.requested[0]?.targets[0], stepUp: 'mcp-client.slice:passkey' }));
});

it('makes a token without a passkey for ordinary permissions, shows it once, and forgets it when closed', async () => {
  calls.create.mockResolvedValue({ ...none, connections: [client('c-2', 'Bench')], token: 'gsmcp_once', connectionId: 'c-2' });
  await open(none);
  await startToken();
  await press(button('Make token'));
  expect(stepUps.requested).toEqual([]);
  expect(calls.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: 'Bench', scope: { kind: 'user' }, capabilities: ['rpc.read', 'session.prompt'], ttlMs: null, stepUp: null }));
  expect(dialog()?.textContent).toContain('gsmcp_once');
  await press(button('Done'));
  await row('c-2');
  expect(document.body.innerHTML).not.toContain('gsmcp_once');
});

it('gives a Member only their projects and what their role there allows, each other permission off with the reason', async () => {
  calls.create.mockResolvedValue(none);
  await open({ ...none, ceiling: sliceCeiling({ accountRole: 'member', memberships: [{ projectId: 'orchard-1', projectName: 'Orchard', role: DEFAULT_PROJECT_ROLES.designer }] }) });
  await startToken();
  expect(dialog()?.textContent).toContain("Your team role (Member) can't grant the whole team: pick projects.");
  expect(switchOf('Fleet')?.getAttribute('aria-disabled')).toBe('true');
  expect(dialog()?.textContent).toContain("Your team role (Member) can't grant fleet.control: only Owners and Admins can");
  expect(switchOf('Lifecycle control')?.getAttribute('aria-disabled')).toBe('true');
  expect(switchOf('Read')?.getAttribute('aria-disabled')).not.toBe('true');
  await press(button('Make token'));
  expect(calls.create).toHaveBeenCalledWith(expect.objectContaining({ scope: { kind: 'project', projectId: 'orchard-1' }, capabilities: ['rpc.read', 'session.prompt'], ttlMs: 30 * 86_400_000 }));
});

it('asks for a passkey for a powerful permission, or for the recovery key where there is no passkey', async () => {
  calls.create.mockResolvedValue({ ...none, token: 'gsmcp_once', connectionId: 'c-2' });
  await open(none);
  await startToken();
  await press(switchOf('Device management'));
  const [action] = stepUps.requested;
  expect(action?.purpose).toBe('mcp-token.create');
  await press(button('Make token with passkey'));
  expect(calls.create).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: ['rpc.read', 'session.prompt', 'devices.manage'], inviteId: action?.targets[0], stepUp: 'mcp-token.create:passkey' }));
  await press(button('Done') ?? button('Cancel'));
  stepUps.passkeyAvailable = false;
  await startToken();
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
