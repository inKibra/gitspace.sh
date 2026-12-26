// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import { machineProfileHash } from '@gitspace/protocol-environment';
import type { StepUp } from '../passkeys.js';
import { MachineProfilesPage } from './machine-profiles.js';

// Step-ups the page asks for: each proof names its purpose and targets.
const stepUps = vi.hoisted(() => ({ requested: new Array<StepUpAction>() }));
vi.mock('../passkeys.js', () => ({
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return { action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => `${action.purpose}:${action.targets.join('/')}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}` };
  },
}));
const rpc = vi.hoisted(() => ({
  list: vi.fn(), save: vi.fn(), remove: vi.fn(), propose: vi.fn(), approve: vi.fn(), decline: vi.fn(), approveForTeam: vi.fn(), machineDecision: vi.fn(), machines: vi.fn(), people: vi.fn(), proofs: new Array<string | null>(),
}));
const session = vi.hoisted(() => ({ viewer: { principalId: 'maya', accountRole: 'admin' } }));
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => session.viewer }));
vi.mock('../rpc-client.js', () => {
  const client = (proof: string | null) => ({
    machine: { profiles: {
      list: rpc.list, remove: rpc.remove, propose: rpc.propose, decline: rpc.decline,
      save: (input: unknown) => { rpc.proofs.push(proof); return rpc.save(input); },
      approve: (input: unknown) => { rpc.proofs.push(proof); return rpc.approve(input); },
      approveForTeam: (input: unknown) => { rpc.proofs.push(proof); return rpc.approveForTeam(input); },
      machineDecision: (input: unknown) => { rpc.proofs.push(proof); return rpc.machineDecision(input); },
    } },
    machines: rpc.machines, people: { list: rpc.people },
  });
  return { rpcClient: client(null), stepUpRpcClient: (proof: string) => client(proof) };
});

const ok = <T,>(value: T) => ({ status: 'ok', value });
const V1 = `sha256:${'a'.repeat(64)}`;
const V2 = `sha256:${'b'.repeat(64)}`;
const CHECKS = [{ label: 'bun', command: 'bun --version', install: 'curl -fsSL https://bun.sh/install | bash' }];
const WEB = { id: 'web', name: 'Web', summary: 'bun, gh', image: null, createdBy: 'maya', versions: [{ n: 1, hash: V1, checks: CHECKS, setup: 'curl -fsSL https://bun.sh/install | bash\n', teardown: '', by: 'maya', at: 1, note: 'First version' }] };
const READINESS = [{ machineId: 'mini', profileId: 'web', versionHash: V1, state: 'ready', missing: [], checkedAt: 2 }, { machineId: 'box', profileId: 'web', versionHash: V1, state: 'missing', missing: ['bun'], checkedAt: 2 }];
const APPROVED = [{ profileId: 'web', hash: V1, by: 'maya', at: 1 }];
const proposal = (over: Record<string, unknown> = {}) => ({
  id: 'p-1', status: 'open', by: 'theo', at: 3, hash: V2,
  input: { profileId: 'web', base: 1, name: 'Web', summary: 'bun, gh', image: null, note: 'Python too', checks: CHECKS, setup: 'mise use -g python@3.12\n', teardown: '' }, ...over,
});
const LIBRARY = { profiles: [WEB], readiness: READINESS, teamApprovals: APPROVED, proposals: [], decisions: [] };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) if (typeof mock === 'function') mock.mockReset();
  rpc.proofs = [];
  session.viewer = { principalId: 'maya', accountRole: 'admin' };
  window.history.replaceState(null, '', '/settings?page=machine-profiles');
  stepUps.requested = [];
  rpc.list.mockResolvedValue(ok(LIBRARY));
  rpc.machines.mockResolvedValue(ok([{ id: 'mini', label: 'Mac mini', state: 'online' }, { id: 'box', label: 'Linux box', state: 'offline' }]));
  rpc.people.mockResolvedValue(ok([{ principalId: 'theo', displayName: 'Theo', email: null }, { principalId: 'maya', displayName: 'Maya', email: null }]));
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const buttons = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter((entry) => entry.textContent?.trim() === text);
/** Waits for the button: a step that names a version by its hash shows once the hash is computed. */
async function click(text: string) {
  const element = await vi.waitFor(() => {
    const button = buttons(text)[0];
    if (!button) throw new Error(`No button ${text}`);
    return button;
  });
  await act(async () => element.click());
  await settle();
}
async function type(label: string, value: string) {
  const field = [...document.body.querySelectorAll('label')].find((candidate) => candidate.textContent?.startsWith(label))?.querySelector('textarea, input')
    ?? [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(field instanceof HTMLTextAreaElement) && !(field instanceof HTMLInputElement)) throw new Error(`Missing field ${label}`);
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(() => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function render(item: string | null = null) {
  if (item !== null) window.history.replaceState(null, '', `/settings?page=machine-profiles&item=${item}`);
  await act(async () => root.render(<MachineProfilesPage heading={{ kicker: 'Team', title: 'Machine profiles' }} />));
  await settle();
}
const row = (id: string) => document.querySelector(`[data-item="${id}"]`)?.textContent ?? '';
const panel = () => document.querySelector('[data-side-panel]');
const line = () => document.querySelector('[data-change-line]')?.textContent ?? '';
const dialogButton = async (text: string) => { await act(async () => buttons(text).at(-1)?.click()); await settle(); };

it('lists each profile with how many machines are ready, and its panel says where it stands on each', async () => {
  await render('web');
  expect(row('web')).toContain('Version 1');
  expect(row('web')).toContain('Approved');
  expect(row('web')).toContain('1 machine');
  expect(panel()?.textContent).toContain('bun --version');
  expect(panel()?.querySelector('[data-machine="mini"]')?.textContent).toContain('Approved for team machines · Ready');
  expect(panel()?.querySelector('[data-machine="box"]')?.textContent).toContain('Missing bun');
  expect(panel()?.textContent).toContain('Version 1 · First version');
});

it('lets a machine’s owner approve the version on it with a passkey, and doesn’t offer that to anyone else', async () => {
  const machines = [{ id: 'mini', label: 'Mac mini', state: 'online' }, { id: 'inas-mac', label: 'Ina’s Mac', state: 'online', owner: 'ina' }];
  rpc.machines.mockResolvedValue(ok(machines));
  // Its checks passed on Ina's Mac, which counts only once she approved it there.
  rpc.list.mockResolvedValue(ok({ ...LIBRARY, readiness: [...READINESS, { ...READINESS[0]!, machineId: 'inas-mac' }] }));
  await render('web');
  expect(row('web')).toContain('1 machine');
  const there = () => panel()?.querySelector('[data-machine="inas-mac"]');
  expect(there()?.textContent).toContain('Waits for ina to approve it here');
  expect(there()?.querySelector('[aria-label^="Approve"]')).toBeNull();
  session.viewer = { principalId: 'ina', accountRole: 'admin' };
  await act(() => root.unmount());
  root = createRoot(container);
  await render('web');
  rpc.machineDecision.mockResolvedValue(ok({ ...LIBRARY, decisions: [{ machineId: 'inas-mac', profileId: 'web', decision: 'approved', hash: V1, by: 'ina', at: 5 }] }));
  await click('Approve…');
  await click('Approve with passkey');
  expect(rpc.machineDecision).toHaveBeenLastCalledWith({ machineId: 'inas-mac', profileId: 'web', hash: V1, decision: 'approved' });
  expect(rpc.proofs.at(-1)).toBe(`machine-profile.machine:inas-mac/web/${V1}:passkey`);
  expect(there()?.getAttribute('data-state')).toBe('approved');
  expect(line()).toContain('Web can run on Ina’s Mac');
});

it('lets an Admin decline a profile on a machine, with a reason of at most 80 letters', async () => {
  rpc.machines.mockResolvedValue(ok([{ id: 'inas-mac', label: 'Ina’s Mac', state: 'online', owner: 'ina' }]));
  await render('web');
  await click('Decline…');
  await type('Why?', 'x'.repeat(81));
  await dialogButton('Decline');
  expect(document.body.textContent).toContain('Keep it to 80 letters');
  expect(rpc.machineDecision).not.toHaveBeenCalled();
  rpc.machineDecision.mockResolvedValue(ok({ ...LIBRARY, decisions: [{ machineId: 'inas-mac', profileId: 'web', decision: 'declined', hash: V1, reason: 'no Xcode here', by: 'maya', at: 5 }] }));
  await type('Why?', 'no Xcode here');
  await dialogButton('Decline');
  expect(rpc.machineDecision).toHaveBeenLastCalledWith({ machineId: 'inas-mac', profileId: 'web', hash: V1, decision: 'declined', reason: 'no Xcode here' });
  expect(panel()?.querySelector('[data-machine="inas-mac"]')?.textContent).toContain('Declined by you: no Xcode here');
});

it('creates a profile and saves a new version with a passkey that names what it holds, and says so', async () => {
  rpc.save.mockResolvedValue(ok(LIBRARY));
  await render();
  await click('New profile…');
  await click('Next');
  expect(document.body.querySelector('[data-flow-error]')?.textContent).toBe('Give it a name.');
  await type('Name', 'iOS');
  await type('What it looks for', 'Xcode');
  await type('Command that works when it is there', 'xcodebuild -version');
  await type('Setup script', 'xcodebuild -downloadPlatform iOS');
  await click('Next');
  const created = await machineProfileHash({ checks: [{ label: 'Xcode', command: 'xcodebuild -version', install: '' }], setup: 'xcodebuild -downloadPlatform iOS', teardown: '' });
  await click('Create with passkey');
  expect(rpc.save).toHaveBeenLastCalledWith({ name: 'iOS', summary: '', image: null, note: '', checks: [{ label: 'Xcode', command: 'xcodebuild -version', install: '' }], setup: 'xcodebuild -downloadPlatform iOS', teardown: '', hash: created });
  expect(rpc.proofs.at(-1)).toBe(`machine-profile.approve:profile/new:iOS/${created}:passkey`);
  expect(line()).toContain('iOS is ready');
  await act(async () => document.querySelector<HTMLElement>('[data-item="web"]')?.click());
  await click('New version…');
  await type('Setup script', 'mise use -g bun@1.3');
  await type('What changed?', 'bun 1.3');
  await click('Next');
  await click('Save version 2 with passkey');
  const second = await machineProfileHash({ checks: CHECKS, setup: 'mise use -g bun@1.3', teardown: '' });
  expect(rpc.save).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'web', expected: 1, setup: 'mise use -g bun@1.3', note: 'bun 1.3', checks: CHECKS, hash: second }));
});

it('approves an older proposal against the current version, which it shows beside it, or declines it with a reason', async () => {
  const V3 = `sha256:${'c'.repeat(64)}`;
  const current = { ...WEB, versions: [{ ...WEB.versions[0]!, n: 2, hash: V3 }, WEB.versions[0]!] };
  rpc.list.mockResolvedValue(ok({ ...LIBRARY, profiles: [current], teamApprovals: [], proposals: [proposal()] }));
  await render();
  expect(row('web')).toContain('Not approved');
  expect(document.body.textContent).toContain('version 2 is current, so you compare it with that one');
  await click('Review…');
  expect(document.body.textContent).toContain('Version 2 was saved after this was proposed');
  expect(document.body.textContent).toContain('mise use -g python@3.12');
  await click('Decline…');
  expect(buttons('Decline').at(-1)?.disabled).toBe(true);
  await type('Why?', 'Every project still needs bun');
  rpc.decline.mockResolvedValue({ status: 'error', error: new Error('It was decided already') });
  await dialogButton('Decline');
  expect(rpc.decline).toHaveBeenLastCalledWith({ proposalId: 'p-1', reason: 'Every project still needs bun' });
  expect(document.querySelector('[data-flow-error]')).not.toBeNull();
  await dialogButton('Cancel');
  rpc.approve.mockResolvedValue(ok({ ...LIBRARY, proposals: [proposal({ status: 'approved', decidedBy: 'maya', decidedAt: 4 })] }));
  await click('Review…');
  await click('Approve with passkey');
  expect(rpc.approve).toHaveBeenLastCalledWith({ proposalId: 'p-1', hash: V2, against: 2 });
  expect(rpc.proofs.at(-1)).toBe(`machine-profile.approve:proposal/p-1/${V2}:passkey`);
  expect(line()).toContain('Web is approved, as version 3');
  expect(document.body.textContent).toContain('approved by you');
});

it('approves for team machines a version saved before saves approved it', async () => {
  rpc.list.mockResolvedValue(ok({ ...LIBRARY, teamApprovals: [] }));
  rpc.approveForTeam.mockResolvedValue(ok(LIBRARY));
  await render('web');
  await click('Approve for team machines…');
  await click('Approve with passkey');
  expect(rpc.approveForTeam).toHaveBeenLastCalledWith({ id: 'web', hash: V1 });
  expect(rpc.proofs.at(-1)).toBe(`machine-profile.approve:profile/web/${V1}:passkey`);
  expect(buttons('Approve for team machines…')).toEqual([]);
});
