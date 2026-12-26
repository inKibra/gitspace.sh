// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import type { MachineDiscardConfirmation } from '@gitspace/protocol/machine-discard';
import type { CloudImageSelection } from '@gitspace/protocol/cloud-image';
import { failedUpdateFixture } from './App.js';
import { MachineSettings } from './SettingsPage.js';

const noop = async () => {};
function render(overrides: Partial<ComponentProps<typeof MachineSettings>> = {}) {
  return act(() => root.render(<MachineSettings whose="team" machines={[]} onUpdateMachine={noop} onSetMachineAgentAttach={noop} onSetMachineCommandSandbox={noop} onCreateSandbox={noop} onControlMachine={noop} onDestroyMachine={noop} onRemoveMachine={noop} cloudImages={[]} cloudImageDefault={null} cloudImageError={null} onChangeCloudImage={noop} onRecoverCloudImage={noop} onSetCloudImageDefault={noop} machineViewer={overrides.machineViewer ?? null} machinePeople={[]} onSetMachineOwner={noop} deployment={null} {...overrides} />));
}

let container: HTMLDivElement;
let root: Root;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  vi.stubGlobal('confirm', vi.fn(() => true));
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  if (root) await act(() => root.unmount());
  container?.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
async function button(label: string) {
  const target = [...document.body.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (!target) throw new Error(`Missing button: ${label}`);
  await act(() => target.click());
}
async function phrase(value: string) {
  const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Confirm machine name"]');
  if (!input) throw new Error('Missing discard confirmation input');
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function fixture(action: MachineDiscardConfirmation['action']) {
  const confirmation: MachineDiscardConfirmation = { machineId: 'cloud-a', action, token: 'bound-work-and-revision-token' };
  const refusal = rpcErrors.machineDiscardRequired({ message: 'Workspace checkpoint could not publish local work.', confirmation, workspaces: [{ projectId: 'project-alpha', workspaceId: 'workspace-review', generation: 7, reason: 'unpublished-local-work' }] });
  const invoke = vi.fn(async (approval?: MachineDiscardConfirmation) => { if (!approval) throw refusal; });
  const control = vi.fn(async (_action: 'sleep' | 'resume', _id: string, approval?: MachineDiscardConfirmation) => invoke(approval));
  const destroy = vi.fn(async (_id: string, approval?: MachineDiscardConfirmation) => invoke(approval));
  await render({ machines: [{ id: 'cloud-a', label: 'Review cloud', state: 'online', kind: 'sandbox', provider: 'cloudflare-sandbox', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null }], onControlMachine: control, onDestroyMachine: destroy });
  await button(action === 'sleep' ? 'Stop' : 'Destroy');
  return { confirmation, invoke, control, destroy };
}
it.each(['sleep', 'destroy'] as const)('requires the machine name before explicitly discarding refused %s work', async (action) => {
  const { confirmation, invoke, control, destroy } = await fixture(action);
  expect(document.body.textContent).toContain('project-alpha');
  expect(document.body.textContent).toContain('workspace-review');
  expect(invoke).toHaveBeenCalledTimes(1);
  await phrase('Wrong machine');
  await button(action === 'sleep' ? 'Discard and stop' : 'Discard and destroy');
  expect(invoke).toHaveBeenCalledTimes(1);
  await phrase('Review cloud');
  await button(action === 'sleep' ? 'Discard and stop' : 'Discard and destroy');
  expect(invoke).toHaveBeenCalledTimes(2);
  if (action === 'sleep') expect(control).toHaveBeenLastCalledWith('sleep', 'cloud-a', confirmation);
  else expect(destroy).toHaveBeenLastCalledWith('cloud-a', confirmation);
});
it('cancels refused discard without sending confirmation', async () => {
  const { invoke } = await fixture('sleep');
  await phrase('Review cloud');
  await button('Cancel discard');
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(document.body.querySelector('input[aria-label="Confirm machine name"]')).toBeNull();
});
it('keeps every other machine and its discard dialog usable while one machine operation hangs', async () => {
  const machine = (id: string, label: string) => ({ id, label, state: 'online' as const, kind: 'sandbox' as const, provider: 'cloudflare-sandbox' as const, notes: '', desiredState: 'online' as const, lifecycleRevision: 1, operationId: null, error: null });
  const confirmation: MachineDiscardConfirmation = { machineId: 'cloud-b', action: 'sleep', token: 'bound-work-and-revision-token' };
  const refusal = rpcErrors.machineDiscardRequired({ message: 'Workspace checkpoint could not publish local work.', confirmation, workspaces: [{ projectId: 'project-alpha', workspaceId: 'workspace-review', generation: 7, reason: 'unpublished-local-work' }] });
  const hung = Promise.withResolvers<void>();
  const destroy = vi.fn((_id: string) => hung.promise);
  const control = vi.fn(async (_action: 'sleep' | 'resume', _id: string, approval?: MachineDiscardConfirmation) => { if (!approval) throw refusal; });
  await render({ machines: [machine('cloud-a', 'Stuck cloud'), machine('cloud-b', 'Healthy cloud')], onControlMachine: control, onDestroyMachine: destroy });
  // The nearest ancestor of a machine's title that holds buttons is that machine's card.
  const card = (label: string) => {
    let element = [...document.body.querySelectorAll('*')].find((candidate) => candidate.children.length === 0 && candidate.textContent === label)?.parentElement ?? null;
    while (element && !element.querySelector('button')) element = element.parentElement;
    return element;
  };
  const action = (label: string, text: string) => {
    const target = [...(card(label)?.querySelectorAll('button') ?? [])].find((candidate) => candidate.textContent === text);
    if (!target) throw new Error(`Missing ${text} on ${label}`);
    return target;
  };
  await act(() => action('Stuck cloud', 'Destroy').click());
  expect(destroy).toHaveBeenCalledWith('cloud-a');
  expect(action('Stuck cloud', 'Stop').disabled).toBe(true);
  expect(action('Healthy cloud', 'Destroy').disabled).toBe(false);
  await act(() => action('Healthy cloud', 'Stop').click());
  const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Confirm machine name"]');
  expect(input?.disabled).toBe(false);
  await phrase('Healthy cloud');
  await button('Discard and stop');
  expect(control).toHaveBeenLastCalledWith('sleep', 'cloud-b', confirmation);
  await act(async () => { hung.resolve(); await hung.promise; });
});
it('offers Remove on paired computers, online or offline, but not on cloud machines', async () => {
  const machine = (id: string, label: string, state: 'online' | 'offline', provider: 'physical' | 'cloudflare-sandbox') => ({ id, label, state, kind: provider === 'physical' ? 'physical' as const : 'sandbox' as const, provider, notes: '', desiredState: 'online' as const, lifecycleRevision: 1, operationId: null, error: null });
  const remove = vi.fn(async (_id: string) => {});
  const confirm = vi.fn((_message?: string) => true);
  vi.stubGlobal('confirm', confirm);
  await render({ machines: [machine('laptop', 'Laptop', 'online', 'physical'), machine('desktop', 'Desktop', 'offline', 'physical'), machine('cloud-a', 'Review cloud', 'online', 'cloudflare-sandbox')], onRemoveMachine: remove });
  const removeButtons = [...document.body.querySelectorAll('button')].filter((candidate) => candidate.textContent === 'Remove');
  expect(removeButtons).toHaveLength(2);
  await act(() => removeButtons[1]!.click());
  expect(confirm.mock.calls[0]?.[0]).toContain('Desktop');
  expect(confirm.mock.calls[0]?.[0]).toContain('gitspace machine remove');
  expect(remove).toHaveBeenCalledWith('desktop');
  confirm.mockReturnValue(false);
  await act(() => removeButtons[0]!.click());
  expect(remove).toHaveBeenCalledTimes(1);
});
it('shows team image verification progress and failure beside the pin action', async () => {
  const verification = Promise.withResolvers<void>();
  const pin = vi.fn((_selection: CloudImageSelection) => verification.promise);
  const machine = (id: string) => ({ id, label: id, state: 'online' as const, kind: 'sandbox' as const, provider: 'cloudflare-sandbox' as const, notes: '', desiredState: 'online' as const, lifecycleRevision: 1, operationId: null, error: null });
  // Machines push the image panel far below the section's top-level alert.
  await render({ machines: [machine('cloud-a'), machine('cloud-b')], onSetCloudImageDefault: pin });
  await button('Choose team image');
  await act(() => document.body.querySelector<HTMLElement>('[aria-label="Cloud image source"]')!.click());
  await act(() => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === 'Custom immutable OCI image')!.click());
  const image = `ghcr.io/team/image@sha256:${'a'.repeat(64)}`;
  const input = document.body.querySelector<HTMLInputElement>('input[placeholder^="registry.example.com"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, image);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await button('Verify and pin default');
  expect(pin).toHaveBeenCalledWith({ kind: 'custom', image });
  let panel = [...document.body.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Verify and pin default')!.parentElement;
  while (panel && !panel.textContent?.includes('Choose team cloud image')) panel = panel.parentElement;
  expect(panel?.querySelector('[role="status"]')?.textContent).toContain('Verifying');
  await act(async () => { verification.reject(rpcErrors.operationFailed({ operation: 'set cloud image default', message: 'images/prepare returned 409' })); await verification.promise.catch(() => undefined); });
  expect(panel?.querySelector('[role="alert"]')?.textContent).toContain('images/prepare returned 409');
  expect(panel?.querySelector('[role="status"]')).toBeNull();
});

const physical = (id: string, label: string, owner?: string) => ({ id, label, state: 'online' as const, kind: 'physical' as const, provider: 'physical' as const, notes: '', desiredState: 'online' as const, lifecycleRevision: 0, operationId: null, error: null, ...(owner === undefined ? {} : { owner }) });
const buttons = () => [...document.body.querySelectorAll('button')].map((candidate) => candidate.textContent);

it('lists only the viewer’s own machines on You › Machines, for a Member with no Give and no team controls', async () => {
  const machines = [physical('m-team', 'Build box'), physical('m-ada', 'Ada laptop', 'p-ada'), physical('m-eli', 'Eli laptop', 'p-eli')];
  for (const accountRole of ['member', 'owner'] as const) {
    await render({ whose: 'yours', machineViewer: { principalId: 'p-ada', accountRole }, machines });
    expect(container.textContent, accountRole).toContain('Ada laptop');
    expect(container.textContent, accountRole).not.toContain('Build box');
    expect(container.textContent, accountRole).not.toContain('Eli laptop');
    expect(container.querySelector('[data-machines-everyone]'), accountRole).toBeNull();
    expect(buttons(), accountRole).toEqual(expect.arrayContaining(['Notes', 'Remove']));
    expect(buttons(), accountRole).not.toContain('Create cloud machine');
    expect(buttons(), accountRole).not.toContain('Choose team image');
  }
  await render({ whose: 'yours', machineViewer: { principalId: 'p-ada', accountRole: 'member' }, machines });
  expect(buttons()).not.toContain('Give to …');
});

it('lists an Owner’s Team › Machines as the team’s, with everyone else’s own under Everyone by name, and gives either', async () => {
  await render({ machineViewer: { principalId: 'p-owner', accountRole: 'owner' }, machinePeople: [{ principalId: 'p-eli', name: 'Eli' }], machines: [physical('m-team', 'Build box'), physical('m-eli', 'Eli laptop', 'p-eli'), physical('m-owner', 'Owner laptop', 'p-owner')] });
  const everyone = container.querySelector('[data-machines-everyone]');
  expect(everyone?.textContent).toContain('Eli laptop');
  expect(everyone?.textContent).toContain('Eli’s');
  expect(everyone?.textContent).not.toContain('Build box');
  expect(container.textContent).toContain('Build box');
  expect(container.textContent).not.toContain('Owner laptop');
  expect(buttons().filter((label) => label === 'Give to …')).toHaveLength(2);
  await button('Give to …');
  expect(container.textContent).toContain('Give Build box to …');
});

it('shows a machine that failed its release update with the reason and the release it runs, in warning style', async () => {
  await render({ machines: [{ id: 'studio', label: 'Studio desk', state: 'online', kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null }], deployment: failedUpdateFixture });
  const alert = Array.from(container.querySelectorAll('[role="alert"]')).find((element) => element.textContent?.includes('Update to'));
  expect(alert?.textContent).toBe('On v0.2.0-rc.94 · Update to v0.2.0-rc.95 failed: This release runs on Bun 1.4.4; this machine runs Bun 1.4.0');
  expect(alert?.className).toContain('text-warning');
});

it('says, before the sandbox is turned on, that what runs there now is ended', async () => {
  const onSetMachineCommandSandbox = vi.fn(noop), confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  await render({ onSetMachineCommandSandbox, machines: [{ id: 'studio', label: 'Studio desk', state: 'online', kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null, commandSandbox: 'off' }] });
  const choose = async (label: string) => {
    await act(async () => container.querySelector<HTMLElement>('[aria-label="Command sandbox on Studio desk"]')?.click());
    await act(async () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === label)?.click());
  };
  await choose('Sandbox: on');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('commands and terminals get up to a minute, so save open work first'));
  expect(onSetMachineCommandSandbox).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await choose('Sandbox: on');
  expect(onSetMachineCommandSandbox).toHaveBeenCalledWith('studio', 'on');
});
