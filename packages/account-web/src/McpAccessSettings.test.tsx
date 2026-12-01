// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import { sliceCeiling } from '@gitspace/protocol/mcp-slice';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import type { StepUp } from './passkeys.js';
import type { McpAccessDraft, McpAccessValue } from './mcp-access.js';
import { McpAccessSettings } from './SettingsPage.js';

const stepUps = vi.hoisted(() => ({ passkeyAvailable: true, requested: new Array<StepUpAction>() }));
vi.mock('./passkeys.js', () => ({
  PasskeyError: class extends Error {},
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return {
      action, required: true, passkeyAvailable: stepUps.passkeyAvailable, expiresAt: Date.now() + 120_000,
      withPasskey: async () => `${action.purpose}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}`,
    };
  },
}));

let status: McpAccessValue;
const fallback: McpAccessValue = { revision: 3, endpoint: 'https://alice.gitspace.sh/mcp', connections: [] };
let drafts: McpAccessDraft[];
let container: HTMLDivElement;
let root: Root;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  stepUps.passkeyAvailable = true; stepUps.requested = []; drafts = []; status = fallback;
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});
async function settle() { await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; }); }
function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll('button')].filter(candidate => candidate.textContent?.trim() === text).at(-1);
  if (!found) throw new Error(`Missing button ${text}`);
  return found;
}
async function press(element: HTMLElement) { await act(async () => { element.click(); }); await settle(); }
async function type(input: HTMLInputElement, value: string) {
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
/** Flips the permission switch labelled `label` in the dialog. */
async function toggle(label: string) {
  const found = [...document.body.querySelectorAll<HTMLElement>('[id]')].find(candidate => candidate.textContent === label && document.body.querySelector(`[aria-labelledby="${candidate.id}"]`));
  if (!found) throw new Error(`Missing switch ${label}`);
  await press(found);
}
/** Whether the permission switch labelled `label` in the dialog is disabled. */
function switchDisabled(label: string): boolean {
  const named = [...document.body.querySelectorAll<HTMLElement>('[id]')].find(candidate => candidate.textContent === label && document.body.querySelector(`[aria-labelledby="${candidate.id}"]`));
  const found = named ? document.body.querySelector<HTMLElement>(`[aria-labelledby="${named.id}"]`) : null;
  if (!found) throw new Error(`Missing switch ${label}`);
  return found.getAttribute('aria-disabled') === 'true';
}
async function mount() {
  await act(async () => root.render(<McpAccessSettings projects={[]} canManageMcp canCreateMcp onMcpStatus={async () => status}
    onMcpCreate={async (_revision, draft) => { drafts.push(draft); return { ...status, revision: 4 }; }} onMcpRotate={async () => status} onMcpDisable={async () => status}
    onMcpRegrant={async (_revision, _connectionId, draft) => { drafts.push(draft); return status; }} />));
  await settle();
}
async function render() {
  await mount();
  await press(button('Add connection'));
  await type(document.body.querySelector<HTMLInputElement>('input[placeholder="Laptop, CI, Claude Desktop"]')!, 'Agent');
  await settle();
}

it('edits a connection: narrowing saves without a passkey and keeps the expiry; widening asks for an mcp-client.slice step-up naming the new invitation', async () => {
  const expiresAt = Date.now() + 7 * 86_400_000;
  status = { ...fallback, connections: [{ connectionId: 'c-1', label: 'Desk', kind: 'token', clientId: null, active: true, deviceId: 'd-1', scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], expiresAt, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', oauth: null }] };
  await mount();
  await press(button('Edit'));
  await toggle('Write');
  expect(stepUps.requested).toEqual([]);
  await press(button('Save'));
  expect(drafts).toEqual([expect.objectContaining({ label: 'Desk', scope: { kind: 'user' }, capabilities: ['rpc.read'], stepUp: null })]);
  const kept = drafts[0]?.ttlMs ?? 0;
  expect(Date.now() + kept).toBeLessThanOrEqual(expiresAt);
  expect(Date.now() + kept).toBeGreaterThan(expiresAt - 5 * 60_000);

  await press(button('Edit'));
  await toggle('Device management');
  expect(stepUps.requested).toEqual([{ purpose: 'mcp-client.slice', targets: [expect.any(String)] }]);
  expect(document.body.textContent).toContain('This widens the client’s access');
  await press(button('Widen access'));
  expect(drafts.at(-1)).toMatchObject({ capabilities: ['rpc.read', 'rpc.write', 'devices.manage'], inviteId: stepUps.requested[0]?.targets[0], stepUp: 'mcp-client.slice:passkey' });
});

it('adds a connection with ordinary permissions without asking for a passkey; a server with no ceiling keeps "until revoked"', async () => {
  await render();
  await press(button('Add connection'));
  expect(stepUps.requested).toEqual([]);
  expect(drafts).toEqual([expect.objectContaining({ label: 'Agent', scope: { kind: 'user' }, capabilities: ['rpc.read', 'session.prompt'], ttlMs: null, stepUp: null })]);
});

it('offers a Member a slice of their projects, disables capabilities their roles refuse with the reason, and expires in 30 days', async () => {
  status = { ...fallback, ceiling: sliceCeiling({ accountRole: 'member', memberships: [{ projectId: 'orchard-1', projectName: 'Orchard', role: DEFAULT_PROJECT_ROLES.designer }] }) };
  await render();
  expect(document.body.textContent).toContain('Your account role (Member) can\'t grant the whole account: pick projects. Only projects you’re in');
  expect(switchDisabled('Fleet')).toBe(true);
  expect(document.body.textContent).toContain('Your account role (Member) can\'t grant fleet.control: only Owners and Admins can');
  expect(switchDisabled('Lifecycle control')).toBe(true);
  expect(document.body.textContent).toContain('Your project role in Orchard (Designer) can\'t approve environment requests');
  expect(switchDisabled('Read')).toBe(false);
  await press(button('Add connection'));
  expect(drafts).toEqual([expect.objectContaining({ scope: { kind: 'project', projectId: 'orchard-1' }, capabilities: ['rpc.read', 'session.prompt'], ttlMs: 30 * 86_400_000 })]);
});

it('asks for an mcp-token.create step-up naming the invitation when a powerful permission is ticked, by passkey or by recovery key with none enrolled', async () => {
  await render();
  await toggle('Device management');
  expect(stepUps.requested).toHaveLength(1);
  const [action] = stepUps.requested;
  expect(action).toMatchObject({ purpose: 'mcp-token.create' });
  expect(document.body.textContent).toContain('These permissions need your passkey');
  await press(button('Add connection'));
  expect(drafts.at(-1)).toMatchObject({ capabilities: ['rpc.read', 'session.prompt', 'devices.manage'], inviteId: action?.targets[0], stepUp: 'mcp-token.create:passkey' });
  stepUps.passkeyAvailable = false;
  await settle();
  await press(button('Add connection'));
  await type(document.body.querySelector<HTMLInputElement>('input[placeholder="Laptop, CI, Claude Desktop"]')!, 'Agent');
  await toggle('Device management');
  expect(document.body.textContent).toContain('This account has no passkey yet, so confirm with your recovery key.');
  expect(button('Add connection').disabled).toBe(true);
  await type(document.body.querySelector<HTMLInputElement>('input[placeholder="gsr_…"]')!, 'gsr_answer');
  await press(button('Confirm with recovery key'));
  await press(button('Add connection'));
  expect(drafts.at(-1)).toMatchObject({ stepUp: 'mcp-token.create:gsr_answer' });
});
