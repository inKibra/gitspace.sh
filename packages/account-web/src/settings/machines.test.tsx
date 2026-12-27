// @vitest-environment happy-dom
import { act, useRef, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserSettings } from '@gitspace/protocol';
import type { CloudImageSelection, CloudImageState } from '@gitspace/protocol/cloud-image';
import type { MachineDiscardConfirmation } from '@gitspace/protocol/machine-discard';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import { failedUpdateFixture } from '../App.js';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import type { StepUp } from '../passkeys.js';
import type { SettingsMachineView } from './props.js';
import { MachinesSettings } from './machines.js';

const rpc = vi.hoisted(() => ({ members: vi.fn(), connections: vi.fn(), endEarlier: vi.fn(), commandSettings: vi.fn(), setLogin: vi.fn(), ownerChange: vi.fn(), proofs: new Array<string>() }));
const ok = <T,>(value: T) => ({ status: 'ok', value });
vi.mock('../rpc-client.js', () => ({
  rpcClient: {
    projects: { members: { list: rpc.members } }, mcp: { connections: { list: rpc.connections } }, people: { list: async () => ({ status: 'ok', value: [] }) },
    machines: async () => ({ status: 'ok', value: [] }), machine: { endEarlierPrograms: rpc.endEarlier, commandSettings: rpc.commandSettings, setLogin: rpc.setLogin, ownerChange: rpc.ownerChange, profiles: { list: async () => ({ status: 'ok', value: { profiles: [], readiness: [], decisions: [], teamApprovals: [], proposals: [] } }) } },
  },
  stepUpRpcClient: (proof: string) => { rpc.proofs.push(proof); return { machine: { setLogin: rpc.setLogin } }; },
}));
vi.mock('../passkeys.js', () => ({
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => action.purpose, withRecoveryKey: async () => action.purpose }),
}));
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => ({ principalId: 'maya', accountRole: 'owner', owner: { principalId: 'maya', name: 'Maya' } }),
  useAccountDirectorySnapshot: () => ({ value: {
    placements: [], projects: [{ id: 'riverbend', name: 'Riverbend Bakery' }, { id: 'storefront', name: 'Storefront' }],
    workspaces: [{ id: 'winter-menu', projectId: 'riverbend', name: 'Winter menu', attachedMachineIds: ['build-box'] }],
  } }),
}));

const stamp = '2026-11-30T00:00:00.000Z';
const settings: UserSettings = { version: 1, revision: 2, onboardingComplete: true, profile: { displayName: 'Maya Park', handle: null }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
const computer = (id: string, label: string, owner?: string): SettingsMachineView => ({ id, label, state: 'online', kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null, ...(owner === undefined ? {} : { owner }) });
const cloud = (id: string, label: string): SettingsMachineView => ({ ...computer(id, label), kind: 'sandbox', provider: 'cloudflare-sandbox' });
const machines = [computer('build-box', 'Build box'), computer('mayas-laptop', 'Maya’s laptop', 'maya'), computer('minas-laptop', 'Mina’s laptop', 'mina'), computer('sams-desk', 'Sam’s desk', 'sam')];
const people = [{ principalId: 'maya', name: 'Maya' }, { principalId: 'mina', name: 'Mina' }, { principalId: 'sam', name: 'Sam' }];
const noop = async (): Promise<void> => undefined;

let root: Root;
let container: HTMLDivElement;
const onSave = vi.fn<(settings: UserSettings) => Promise<void>>();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  for (const mock of [rpc.members, rpc.connections, rpc.commandSettings, rpc.setLogin, rpc.ownerChange, onSave]) mock.mockReset();
  rpc.proofs.length = 0;
  rpc.members.mockResolvedValue(ok([]));
  rpc.connections.mockResolvedValue(ok([]));
  rpc.commandSettings.mockResolvedValue(ok({ commandSandbox: 'on', decider: 'no', found: [], logins: [], projects: [] }));
  rpc.ownerChange.mockImplementation(async ({ owner }: { owner: string | null }) => ok({ stops: owner === null ? [] : [{ projectId: 'riverbend', workspaceId: 'winter-menu', name: 'Winter menu' }] }));
  onSave.mockResolvedValue(undefined);
  window.history.replaceState(null, '', '/settings?page=machines');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

type Props = ComponentProps<typeof MachinesSettings>;
/** The page over settings that keep what it saves, as the app does: an `onSave` made before another save is refused. */
function Kept(props: Partial<Props>) {
  const [kept, setKept] = useState(settings);
  const revision = useRef(settings.revision);
  return <MachinesSettings whose="team" heading={{ kicker: 'Team', title: 'Machines' }} settings={kept} onSave={async (next) => {
    if (kept.revision !== revision.current) throw rpcErrors.operationFailed({ operation: 'x', message: 'Someone saved these settings since you opened them' });
    await onSave(next);
    revision.current += 1;
    setKept({ ...next, revision: revision.current });
  }} projects={[{ id: 'riverbend', name: 'Riverbend Bakery' }, { id: 'storefront', name: 'Storefront' }]} machines={machines} machineViewer={{ principalId: 'maya', accountRole: 'owner' }} machinePeople={people}
    onUpdateMachine={noop} onSetMachineAgentAttach={noop} onSetMachineCommandSandbox={noop} onCreateSandbox={noop} onControlMachine={noop} onDestroyMachine={noop} onRemoveMachine={noop} cloudImages={[]} cloudImageDefault={null} cloudImageError={null}
    onChangeCloudImage={noop} onRecoverCloudImage={noop} onSetCloudImageDefault={noop} onSetMachineOwner={noop} deployment={null} {...props} />;
}
async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
async function render(props: Partial<Props> = {}) {
  await act(() => root.render(<Kept {...props} />));
  await settle();
}
const listed = () => [...container.querySelectorAll('[data-item]')].map((row) => row.getAttribute('data-item'));
const panel = () => container.querySelector<HTMLElement>('[data-side-panel]');
const dialog = () => document.body.querySelector<HTMLElement>('[data-flow]');
const button = (name: string, within: ParentNode = document.body) => [...within.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
async function press(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
const click = (name: string) => press(button(name));
const open = (id: string) => press(container.querySelector<HTMLElement>(`[data-item="${id}"]`));
const toggle = (label: string) => [...document.body.querySelectorAll<HTMLElement>('[role="switch"]')].find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent) === label || entry.closest('label, div')?.textContent?.includes(label));
async function type(value: string) {
  const input = dialog()?.querySelector<HTMLInputElement>('input:not([type="hidden"])');
  if (!input) throw new Error('No field in the dialog');
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}

it('says that a computer whose setup waited for an answer was removed', async () => {
  window.history.replaceState(null, '', '/settings?page=my-machines&item=old-laptop&do=approve%3Aovens');
  await act(() => root.render(<Kept whose="yours" />));
  await settle();
  expect(container.textContent).toContain('That computer isn’t connected any more, so there is nothing to approve or decline.');
  expect(window.location.search).not.toContain('do=');
});

it('lists every machine for Owners and Admins under Team, with whose it is, and only their own under You', async () => {
  for (const accountRole of ['owner', 'admin'] satisfies AccountRole[]) {
    await render({ machineViewer: { principalId: 'maya', accountRole } });
    expect(listed(), accountRole).toEqual(['build-box', 'mayas-laptop', 'minas-laptop', 'sams-desk']);
    expect([...container.querySelectorAll('[data-item]')].map((row) => row.children[1]?.textContent)).toEqual(['Team', 'Yours', 'Mina’s', 'Sam’s']);
    await render({ whose: 'yours', machineViewer: { principalId: 'maya', accountRole } });
    expect(listed(), accountRole).toEqual(['mayas-laptop']);
  }
});

it('shows a Member the team’s machines beside their own, never another person’s, and nothing to change on a team machine', async () => {
  await render({ whose: 'yours', machineViewer: { principalId: 'mina', accountRole: 'member' }, machines: [...machines, cloud('cloud-1', 'cloud-1')] });
  expect(listed()).toEqual(['build-box', 'cloud-1', 'minas-laptop']);
  expect(button('Change the cloud image…')).toBeUndefined();
  for (const id of ['build-box', 'cloud-1']) {
    await open(id);
    // It closes, its workspaces fold, and it can be their default machine: nothing else.
    expect([...panel()?.querySelectorAll('button') ?? []].map((entry) => entry.getAttribute('aria-label') ?? entry.textContent).filter((name) => name !== 'driving'), id).toEqual(['Close']);
    expect(panel()?.textContent).toContain('Owners and Admins manage team machines.');
  }
  await open('minas-laptop');
  expect(button('Remove…', panel() ?? undefined)).toBeDefined();
  expect(button('Edit notes…', panel() ?? undefined)).toBeDefined();
  expect(button('Give to…', panel() ?? undefined)).toBeUndefined();
});

it('gives a machine to someone, and takes it back on Undo', async () => {
  const give = vi.fn<Props['onSetMachineOwner']>(noop);
  await render({ onSetMachineOwner: give });
  await open('build-box');
  await click('Give to…');
  await press(document.body.querySelector<HTMLElement>('[aria-label="Who"]'));
  await press([...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === 'Mina'));
  expect(rpc.ownerChange).toHaveBeenLastCalledWith({ machineId: 'build-box', owner: 'mina' });
  expect(dialog()?.textContent).toContain('No new commands there for this workspace:Winter menu. Mina isn’t driving it.');
  expect(dialog()?.textContent).toContain('What runs there now keeps running');
  await click('Give');
  expect(give).toHaveBeenLastCalledWith('build-box', 'mina');
  expect(dialog()).toBeNull();
  await click('Undo');
  expect(give).toHaveBeenLastCalledWith('build-box', null);
});

const stopped = (confirmation: MachineDiscardConfirmation) => rpcErrors.machineDiscardRequired({ message: 'Workspace checkpoint could not publish local work.', confirmation, workspaces: [{ projectId: 'riverbend', workspaceId: 'winter-menu', generation: 7, reason: 'unpublished-local-work' }] });
it.each(['sleep', 'destroy'] as const)('names the work a refused %s would lose, and loses it only once the machine’s name is typed', async (action) => {
  const confirmation: MachineDiscardConfirmation = { machineId: 'cloud-a', action, token: 'bound-work-and-revision-token' };
  const control = vi.fn(async (_action: 'sleep' | 'resume', _id: string, approval?: MachineDiscardConfirmation) => { if (!approval) throw stopped(confirmation); });
  const destroy = vi.fn(async (_id: string, approval?: MachineDiscardConfirmation) => { if (!approval) throw stopped(confirmation); });
  const invoked = action === 'sleep' ? control : destroy;
  await render({ machines: [cloud('cloud-a', 'Review cloud')], onControlMachine: control, onDestroyMachine: destroy });
  await open('cloud-a');
  if (action === 'sleep') { await click('Stop…'); await click('Stop machine'); }
  else { await click('Destroy…'); expect(button('Destroy machine')?.disabled).toBe(true); await type('Review cloud'); await click('Destroy machine'); }
  expect(dialog()?.textContent).toContain('Unsaved work on Review cloud');
  expect(dialog()?.textContent).toContain('winter-menu, riverbend');
  const discard = action === 'sleep' ? 'Discard and stop' : 'Discard and destroy';
  await type('Wrong machine');
  expect(button(discard)?.disabled).toBe(true);
  expect(invoked).toHaveBeenCalledTimes(1);
  await type('Review cloud');
  await click(discard);
  if (action === 'sleep') expect(control).toHaveBeenLastCalledWith('sleep', 'cloud-a', confirmation);
  else expect(destroy).toHaveBeenLastCalledWith('cloud-a', confirmation);
  expect(dialog()).toBeNull();
});

it('keeps the machine and its unsaved work when the discard is left', async () => {
  const control = vi.fn(async (_action: 'sleep' | 'resume', _id: string, approval?: MachineDiscardConfirmation) => { if (!approval) throw stopped({ machineId: 'cloud-a', action: 'sleep', token: 'bound' }); });
  await render({ machines: [cloud('cloud-a', 'Review cloud')], onControlMachine: control });
  await open('cloud-a');
  await click('Stop…');
  await click('Stop machine');
  await click('Keep the machine');
  expect(control).toHaveBeenCalledTimes(1);
  expect(dialog()).toBeNull();
});

it('leaves every other machine usable while one change hangs', async () => {
  const hung = Promise.withResolvers<void>();
  const control = vi.fn(async (_action: 'sleep' | 'resume', id: string) => { if (id === 'cloud-a') await hung.promise; });
  await render({ machines: [cloud('cloud-a', 'Stuck cloud'), cloud('cloud-b', 'Healthy cloud')], onControlMachine: control });
  await open('cloud-a');
  await click('Stop…');
  await click('Stop machine');
  await click('Close');
  expect(button('Stop…', panel() ?? undefined)?.disabled).toBe(true);
  await open('cloud-b');
  expect(button('Stop…', panel() ?? undefined)?.disabled).toBe(false);
  await click('Stop…');
  await click('Stop machine');
  expect(control).toHaveBeenLastCalledWith('sleep', 'cloud-b');
  expect(dialog()).toBeNull();
  await act(async () => { hung.resolve(); await hung.promise; });
});

it('removes a paired computer once its name is typed, naming the plugins that stop working', async () => {
  const remove = vi.fn(async (_id: string) => undefined);
  rpc.connections.mockResolvedValue(ok([{ label: 'Oven sensors', target: { kind: 'machine', machineId: 'build-box' } }, { label: 'Fixture server', target: { kind: 'machine', machineId: 'sams-desk' } }, { label: 'Linear', target: { kind: 'cloud' } }]));
  await render({ onRemoveMachine: remove });
  await open('build-box');
  expect(button('Destroy…')).toBeUndefined();
  await click('Remove…');
  expect(dialog()?.textContent).toContain('Winter menu, Riverbend Bakery');
  expect(dialog()?.textContent).toContain('Oven sensors');
  expect(dialog()?.textContent).not.toContain('Fixture server');
  expect(button('Remove machine')?.disabled).toBe(true);
  await type('Build box');
  await click('Remove machine');
  expect(remove).toHaveBeenCalledExactlyOnceWith('build-box');
});

it('shows the check of a new cloud image, and its refusal, in the dialog that pins it', async () => {
  const verification = Promise.withResolvers<void>();
  const pin = vi.fn((_selection: CloudImageSelection) => verification.promise);
  await render({ onSetCloudImageDefault: pin });
  await click('Change the cloud image…');
  await press(dialog()?.querySelector<HTMLElement>('[data-choice="custom"]'));
  await type('ghcr.io/crumbco/image:latest');
  expect(button('Check and pin image')?.disabled).toBe(true);
  const image = `ghcr.io/crumbco/image@sha256:${'a'.repeat(64)}`;
  await type(image);
  await click('Check and pin image');
  expect(pin).toHaveBeenCalledWith({ kind: 'custom', image });
  expect(dialog()?.querySelector('[role="status"]')?.textContent).toContain('Checking');
  await act(async () => { verification.reject(rpcErrors.operationFailed({ operation: 'set cloud image default', message: 'images/prepare returned 409' })); await verification.promise.catch(() => undefined); });
  await settle();
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('images/prepare returned 409');
  expect(dialog()?.querySelector('[role="status"]')).toBeNull();
});

const image = `registry.example.com/crumbco/cloud@sha256:${'b'.repeat(64)}`;
const changing = (phase: 'checkpointing' | 'replacing'): CloudImageState => ({ machineId: 'cloud-a', currentImage: image, desiredImage: image, selection: { kind: 'platform-default' }, operation: { id: 'b3c1a1de-0000-4000-8000-000000000001', phase, barrier: true, startedAt: 1, updatedAt: 2, error: 'The new image did not start', resumeSpaceIds: [] } });
it('offers an image change that stopped partway its way on, and the way back only while there is one', async () => {
  const recover = vi.fn<Props['onRecoverCloudImage']>(noop);
  const change = vi.fn<Props['onChangeCloudImage']>(noop);
  const calls: Partial<Props> = { machines: [cloud('cloud-a', 'Review cloud')], onRecoverCloudImage: recover, onChangeCloudImage: change };
  await render({ ...calls, cloudImages: [changing('checkpointing')] });
  await open('cloud-a');
  expect(container.querySelector('[data-item="cloud-a"]')?.textContent).toContain('Blocked');
  expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain('The new image did not start');
  // Nothing else is done to it until that is finished.
  expect(button('Stop…')).toBeUndefined();
  expect(button('Destroy…')).toBeUndefined();
  expect(button('Use another image…')).toBeUndefined();
  await click('Go back to the old image…');
  await click('Go back to the old image');
  expect(recover).toHaveBeenLastCalledWith('cloud-a', 'b3c1a1de-0000-4000-8000-000000000001', true);

  await render({ ...calls, cloudImages: [changing('replacing')] });
  expect(button('Go back to the old image…')).toBeUndefined();
  await click('Use another image…');
  await click('Save workspaces and use this image');
  // Its unsaved work is lost only where someone says so.
  expect(change).toHaveBeenLastCalledWith('cloud-a', { kind: 'platform-default' }, 'b3c1a1de-0000-4000-8000-000000000001', false);
});

it('says why a machine’s update failed, and which release it still runs', async () => {
  await render({ machines: [computer('studio', 'Studio desk')], deployment: failedUpdateFixture });
  expect(container.querySelector('[data-item="studio"]')?.textContent).toContain('Update failed');
  await open('studio');
  const alert = panel()?.querySelector('[role="alert"]')?.textContent;
  expect(alert).toContain('This release runs on Bun 1.4.4; this machine runs Bun 1.4.0');
  expect(alert).toContain('v0.2.0-rc.94');
});

const reporting = (...features: string[]) => ({ ...failedUpdateFixture, machineExecution: {}, machineFeatures: { studio: features } });
/** What the account answers of a machine's settings to somebody who can't let its logins in, but for `settings`. */
const read = (settings: object = {}) => ({ decider: 'no', found: [], logins: [], projects: [], ...settings });
it('says before the sandbox is turned on that what runs there now is ended, and before it is turned off what that opens', async () => {
  const change = vi.fn<Props['onSetMachineCommandSandbox']>(noop);
  const choose = (setting: string) => press(dialog()?.querySelector<HTMLElement>(`[data-choice="${setting}"]`));
  rpc.commandSettings.mockResolvedValue(ok(read({ commandSandbox: 'off' })));
  await render({ onSetMachineCommandSandbox: change, machines: [computer('studio', 'Studio desk')], deployment: reporting('command-sandbox:off') });
  expect(container.querySelector('[data-item="studio"]')?.textContent).toContain('Sandbox: Off');
  await open('studio');
  expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain('commands in any workspace can read and change every project');
  await click('Change the command sandbox…');
  await choose('on');
  expect(dialog()?.textContent).toContain('Commands and terminals get up to a minute, so save open work first');
  expect(change).not.toHaveBeenCalled();
  await click('Save');
  expect(change).toHaveBeenCalledWith('studio', 'on');
  rpc.commandSettings.mockResolvedValue(ok(read({ commandSandbox: 'on' })));
  await click('Close');
  await render({ onSetMachineCommandSandbox: change, machines: [computer('studio', 'Studio desk')], deployment: reporting('command-sandbox:full') });
  await open('studio');
  await click('Change the command sandbox…');
  await choose('off');
  expect(dialog()?.textContent).toContain('Projects would no longer be kept apart');
});

it('says beside a team machine that its sandbox is whole once it restarts, and on a person’s own only in its panel', async () => {
  const deployment = reporting('command-sandbox:restart', 'containers:setup');
  await render({ machines: [computer('studio', 'Studio desk')], deployment });
  expect(container.querySelector('[data-item="studio"]')?.textContent).toContain('Sandbox: Full once this computer restarts');
  await open('studio');
  expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain('Restarting the computer ends it');
  expect(panel()?.textContent).toContain('running this there: gitspace machine allow-docker');
  await render({ machines: [computer('studio', 'Studio desk', 'maya')], deployment });
  expect(container.querySelector('[data-item="studio"]')?.textContent).not.toContain('Sandbox:');
  expect(panel()?.querySelector('[role="alert"]')).toBeNull();
  expect(panel()?.textContent).toContain('Full once this computer restarts');
});

it('names what still runs outside the sandbox, and ends it at once when asked', async () => {
  rpc.endEarlier.mockResolvedValue(ok(null));
  await render({ machines: [computer('build-box', 'Build box')], deployment: { ...failedUpdateFixture, machineExecution: {}, machineFeatures: { 'build-box': ['command-sandbox:earlier', 'outside:winter-menu=2'] } } });
  await open('build-box');
  expect(panel()?.textContent).toContain('Still outside: 2 programs of Winter menu');
  await click('End them now on Build box');
  expect(rpc.endEarlier).toHaveBeenCalledWith({ machineId: 'build-box' });
});

it('lets a project the viewer is alone in use a login of their own computer, with a passkey, and takes it back', async () => {
  const projects = [{ projectId: 'riverbend', name: 'Riverbend Bakery', alone: true }, { projectId: 'storefront', name: 'Storefront', alone: false }];
  const use = { projectId: 'riverbend', login: 'aws' };
  const settings = read({ commandSandbox: 'on', decider: 'you', found: ['aws', 'pulumi'], projects });
  rpc.commandSettings.mockResolvedValue(ok(settings));
  rpc.setLogin.mockImplementation(async ({ allowed }: { allowed: boolean }) => ok({ ...settings, logins: allowed ? [use] : [] }));
  const logins = () => panel()?.querySelector('section[aria-label="Logins"]')?.textContent;
  await render({ machines: [computer('studio', 'Studio desk', 'maya')], deployment: reporting('command-sandbox:full') });
  await open('studio');
  expect(logins()).toContain('Commands have no login of yours unless you let their project use it');
  // The other project has members, so it isn't offered.
  expect(logins()).toContain('add a project secret and use it in an approved script');
  await click('Let a project use a login…');
  expect(dialog()?.textContent).toContain('can use this login, with all its rights, and could send it elsewhere');
  expect(dialog()?.textContent).toContain('a program in this project can also change what the tool finds there, and your own terminal would then use it');
  expect(button('Let it in with passkey')?.disabled).toBe(true);
  await press(document.body.querySelector<HTMLElement>('[aria-label="Project"]'));
  expect([...document.body.querySelectorAll('[role="option"]')].map((option) => option.textContent)).not.toContain('Storefront');
  await press([...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === 'Riverbend Bakery'));
  await press(document.body.querySelector<HTMLElement>('[aria-label="Login"]'));
  await press([...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === 'AWS'));
  await click('Let it in with passkey');
  expect(rpc.setLogin).toHaveBeenLastCalledWith({ machineId: 'studio', ...use, allowed: true });
  expect(rpc.proofs).toEqual(['machine-login.allow']);
  expect(dialog()).toBeNull();
  expect(logins()).toContain('Riverbend Bakery uses AWS');
  await click('Take back AWS from Riverbend Bakery…');
  expect(dialog()?.textContent).toContain('A copy made meanwhile stays valid');
  expect(dialog()?.textContent).toContain('A computer that can’t reach GitSpace keeps the login until it does');
  await click('Take back');
  expect(rpc.setLogin).toHaveBeenLastCalledWith({ machineId: 'studio', ...use, allowed: false });
  expect(logins()).not.toContain('uses AWS');
});

it('lets the team’s only Owner do so on a team machine they connected, only while its sandbox is Full, and else says why not', async () => {
  const projects = [{ projectId: 'riverbend', name: 'Riverbend Bakery', alone: true }], use = { projectId: 'riverbend', login: 'aws' };
  const logins = () => panel()?.querySelector('section[aria-label="Logins"]')?.textContent;
  const show = async (settings: object, ...features: string[]) => {
    rpc.commandSettings.mockResolvedValue(ok(read(settings)));
    if (panel()) await click('Close');
    await render({ machines: [computer('studio', 'Studio desk')], deployment: reporting(...features) });
    await open('studio');
  };
  await show({ decider: 'you', found: ['aws'], projects }, 'command-sandbox:full');
  expect(logins()).toContain('These are the logins of the person this computer runs as');
  await click('Let a project use a login…');
  expect(dialog()?.textContent).toContain('Other projects on this computer can reach the ports this project’s programs open');
  expect(dialog()?.textContent).toContain('somebody else becomes an Owner');
  await click('Cancel');
  // One in use is held back, and the panel says until when.
  await show({ decider: 'you', logins: [use], projects }, 'command-sandbox:restart');
  expect(logins()).toContain('It says “Full once this computer restarts” now, so those above are held back until then. Restart the computer first.');
  expect(button('Let a project use a login…')).toBeUndefined();
  expect(button('Take back AWS from Riverbend Bakery…')).toBeDefined();
  // Where nobody knows who connected it, the viewer says so themselves, under the same passkey.
  await show({ decider: 'connection-unknown', found: ['aws'], projects }, 'command-sandbox:full');
  rpc.setLogin.mockResolvedValue(ok(read({ decider: 'you', found: ['aws'], logins: [use], projects })));
  await click('Let a project use a login…');
  await press(document.body.querySelector<HTMLElement>('[aria-label="Project"]'));
  await press([...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === 'Riverbend Bakery'));
  expect(dialog()?.textContent).toContain('GitSpace doesn’t know who connected Studio desk. I set it up, and the logins on it are mine.');
  const tick = dialog()?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect([tick?.checked, button('Let it in with passkey')?.disabled]).toEqual([false, true]);
  await act(async () => tick?.click());
  await click('Let it in with passkey');
  expect(rpc.setLogin).toHaveBeenLastCalledWith({ machineId: 'studio', ...use, allowed: true, mine: true });
  await click('Let a project use a login…');
  expect(dialog()?.querySelector('input[type="checkbox"]')).toBeNull();
  await click('Cancel');
  for (const [decider, why] of [['several-owners', 'The team has several Owners'], ['connected-by-other', 'Somebody else connected this computer'], ['no', 'The team’s Owner, or the person this computer is given to']] as const) {
    await show({ decider }, 'command-sandbox:full');
    expect(logins()).toContain(why);
    expect(button('Let a project use a login…')).toBeUndefined();
  }
  await click('Close');
  await render({ machines: [computer('studio', 'Studio desk', 'mina')], deployment: reporting('command-sandbox:full') });
  await open('studio');
  expect(logins()).toBeUndefined();
});

it('leaves a Mac’s sandbox off without a warning until somebody turns it on, and says what that takes', async () => {
  const change = vi.fn<Props['onSetMachineCommandSandbox']>(noop);
  rpc.commandSettings.mockResolvedValue(ok(read({ decider: 'you' })));
  const mac = { onSetMachineCommandSandbox: change, machines: [computer('studio', 'Studio desk', 'maya')], deployment: reporting('command-sandbox:untried', 'login:none') };
  await render(mac);
  expect(container.querySelector('[data-item="studio"]')?.textContent).not.toContain('Sandbox:');
  await open('studio');
  expect(panel()?.querySelector('[role="alert"]')).toBeNull();
  const section = (name: string) => panel()?.querySelector(`section[aria-label="${name}"]`)?.textContent;
  expect(section('Command sandbox')).toContain('Not tried on a Mac yet; you can turn it on.');
  expect(section('Command sandbox')).toMatch(/Now.*Off.*Setting.*Off/u);
  expect(section('Logins')).toBe('LoginsCommands run without a sandbox there, so they can use every login on this computer.');
  await click('Change the command sandbox…');
  await press(dialog()?.querySelector<HTMLElement>('[data-choice="on"]'));
  expect(dialog()?.textContent).toContain('No logins can be let in on a Mac');
  expect(dialog()?.textContent).toContain('so save open work first');
  await click('Save');
  expect(change).toHaveBeenCalledWith('studio', 'on');
  rpc.commandSettings.mockResolvedValue(ok(read({ commandSandbox: 'on' })));
  await click('Close');
  await render({ ...mac, deployment: reporting('command-sandbox:restart', 'login:none') });
  await open('studio');
  expect(section('Command sandbox')).toMatch(/Setting.*On/u);
  expect(section('Logins')).toContain('GitSpace can’t let one in on a Mac yet');
  // Any other computer nobody chose a setting for has it on.
  rpc.commandSettings.mockResolvedValue(ok(read()));
  await click('Close');
  await render({ ...mac, deployment: reporting('command-sandbox:full') });
  await open('studio');
  expect(section('Command sandbox')).toMatch(/Setting.*On/u);
  // On the team's Mac other people's work runs beside everyone's files.
  await click('Close');
  await render({ ...mac, machines: [computer('studio', 'Studio desk')] });
  expect(container.querySelector('[data-item="studio"]')?.textContent).toContain('Sandbox: Off');
  await open('studio');
  expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain('Not tried on a Mac yet; you can turn it on.');
});

it('says that a busy machine updates when its work is done, and since when it waits, until the update starts', async () => {
  const execution = failedUpdateFixture.machineExecution?.studio;
  if (!execution) throw new Error('The fixture has no machine');
  const updating = (waitingSince?: string) => ({ ...failedUpdateFixture, machineExecution: { studio: { ...execution, update: { sha: execution.targetSha ?? '', state: 'updating' as const, error: null, waitingSince } } } });
  const since = new Date(2026, 11, 26, 9, 5);
  const row = () => container.querySelector('[data-item="studio"]')?.textContent;
  await render({ machines: [computer('studio', 'Studio desk')], deployment: updating(since.toISOString()) });
  expect(row()).toContain('Updates when its work is done');
  await open('studio');
  expect(panel()?.textContent).toContain(`It has waited since ${since.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} to update to v0.2.0-rc.95. After 30 minutes it updates anyway`);
  await render({ machines: [computer('studio', 'Studio desk')], deployment: updating() });
  expect(row()).toContain('Updating');
  expect(container.textContent).not.toContain('Updates when its work is done');
});

const STARTS = 'Start my new work here when it’s online';
it('starts the viewer’s new work on the machine they switch on, and puts their former choice back on Undo', async () => {
  await render({ whose: 'yours' });
  await open('mayas-laptop');
  await press(toggle(STARTS));
  expect(onSave).toHaveBeenLastCalledWith({ ...settings, defaults: { ...settings.defaults, machineId: 'mayas-laptop' } });
  expect(container.querySelector('[data-item="mayas-laptop"]')?.textContent).toContain('Your new work starts here');
  await click('Undo');
  expect(onSave.mock.lastCall?.[0].defaults.machineId).toBeNull();
  expect(container.querySelector('[data-item="mayas-laptop"]')?.textContent).not.toContain('Your new work starts here');
});

it('offers no one’s own computer to somebody else as the place their work starts', async () => {
  await render();
  await open('build-box');
  expect(panel()?.textContent).toContain(STARTS);
  await open('sams-desk');
  expect(panel()?.textContent).not.toContain(STARTS);
});

it('lists the machines a project can use: those that run it, then the team’s and its members’', async () => {
  rpc.members.mockResolvedValue(ok([{ principalId: 'mina' }]));
  window.history.replaceState(null, '', '/settings?page=machines&for=riverbend');
  await render();
  expect(rpc.members).toHaveBeenCalledWith({ projectId: 'riverbend' });
  expect([...container.querySelectorAll('[data-list-group]')].map((group) => group.getAttribute('data-list-group'))).toEqual(['Running Riverbend Bakery’s workspaces', 'Other machines it can use']);
  expect(listed()).toEqual(['build-box', 'mayas-laptop', 'minas-laptop']);
});
