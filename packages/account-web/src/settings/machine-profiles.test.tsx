// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import { machineProfileHash } from '@gitspace/protocol-environment';
import type { StepUp } from '../passkeys.js';
import { MachineProfiles } from './machine-profiles.js';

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
const RESOURCES_REFUSAL = 'Your account role (Member) can’t manage team machines and browsers';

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
async function click(text: string) {
  const element = buttons(text)[0];
  if (!element) throw new Error(`No button ${text}`);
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
async function render(refusal: string | null, proposes = false, viewer: { principalId: string; accountRole: 'owner' | 'admin' | 'member' } | null = null) {
  await act(async () => root.render(<MachineProfiles refusal={refusal} proposes={proposes} viewer={viewer} />));
  await settle();
}

it('shows a Member the library, each machine\'s readiness and the team approval, with every change refused by their role', async () => {
  await render(RESOURCES_REFUSAL);
  expect(document.querySelector('[data-profile="web"]')?.textContent).toContain('Version 1');
  expect(document.querySelector('[data-profile="web"]')?.textContent).toContain('Approved for team machines');
  expect(document.body.textContent).toContain('bun, gh · Ready on 1 machine');
  for (const label of ['New profile', 'New version']) expect(buttons(label)[0]?.disabled, label).toBe(true);
  expect(buttons('Propose a profile')).toEqual([]);
  expect(document.querySelectorAll(`[data-refused="${RESOURCES_REFUSAL}"]`).length).toBe(3);
  await click('Show');
  const detail = document.querySelector('[data-profile-detail="web"]')?.textContent ?? '';
  expect(detail).toContain('bun --version');
  expect(document.querySelector('[data-profile-detail="web"] [data-machine="mini"]')?.textContent).toContain('Ready');
  expect(document.querySelector('[data-profile-detail="web"] [data-machine="box"]')?.textContent).toContain('Missing bun');
  expect(document.querySelector('[data-profile-state="mini:web"]')?.textContent).toContain('Approved for team machines');
  expect(detail).toContain('Version 1 · First version · Maya');
});

it('lets a machine\'s owner approve the current version on it with a passkey, and shows another Member no decision there', async () => {
  const machines = [{ id: 'mini', label: 'Mac mini', state: 'online' }, { id: 'ada-mac', label: 'Ada’s Mac', state: 'online', owner: 'ada' }];
  rpc.machines.mockResolvedValue(ok(machines));
  rpc.people.mockResolvedValue(ok([{ principalId: 'ada', displayName: 'Ada', email: null }, { principalId: 'maya', displayName: 'Maya', email: null }]));
  await render(RESOURCES_REFUSAL, false, { principalId: 'theo', accountRole: 'member' });
  await click('Show');
  const state = () => document.querySelector('[data-profile-state="ada-mac:web"]');
  expect(state()?.getAttribute('data-state')).toBe('needs-approval');
  expect(state()?.textContent).toContain('Waits for Ada to approve it here');
  expect(state()?.querySelectorAll('button')).toHaveLength(0);
  // Not ready while undecided, though its checks passed there.
  rpc.list.mockResolvedValue(ok({ ...LIBRARY, readiness: [...READINESS, { ...READINESS[0]!, machineId: 'ada-mac' }] }));
  await act(() => root.unmount());
  root = createRoot(container);
  await render(RESOURCES_REFUSAL, false, { principalId: 'ada', accountRole: 'member' });
  expect(document.body.textContent).toContain('bun, gh · Ready on 1 machine');
  await click('Show');
  const decided = { ...LIBRARY, decisions: [{ machineId: 'ada-mac', profileId: 'web', decision: 'approved', hash: V1, by: 'ada', at: 5 }] };
  rpc.machineDecision.mockResolvedValue(ok(decided));
  await click('Approve');
  await click('Approve with passkey');
  expect(stepUps.requested.at(-1)).toEqual({ purpose: 'machine-profile.machine', targets: ['ada-mac', 'web', V1] });
  expect(rpc.machineDecision).toHaveBeenLastCalledWith({ machineId: 'ada-mac', profileId: 'web', hash: V1, decision: 'approved' });
  expect(rpc.proofs.at(-1)).toContain('machine-profile.machine');
  await click('Done');
  expect(state()?.getAttribute('data-state')).toBe('approved');
  expect(state()?.textContent).toContain('Approved by Ada');
});

it('lets an Admin decline a profile on someone\'s machine with a short reason, and the machine reads declined', async () => {
  rpc.machines.mockResolvedValue(ok([{ id: 'ada-mac', label: 'Ada’s Mac', state: 'online', owner: 'ada' }]));
  rpc.people.mockResolvedValue(ok([{ principalId: 'ada', displayName: 'Ada', email: null }, { principalId: 'maya', displayName: 'Maya', email: null }]));
  await render(null, false, { principalId: 'maya', accountRole: 'admin' });
  await click('Show');
  // An Admin declines but never approves on another person's machine.
  expect(document.querySelector('[data-profile-state="ada-mac:web"]')?.textContent).not.toContain('Approve');
  await click('Decline');
  await type('Why', 'x'.repeat(81));
  // The dialog's Decline, after the row's.
  await act(async () => buttons('Decline').at(-1)?.click());
  await settle();
  expect(document.body.textContent).toContain('At most 80 characters');
  expect(rpc.machineDecision).not.toHaveBeenCalled();
  rpc.machineDecision.mockResolvedValue(ok({ ...LIBRARY, decisions: [{ machineId: 'ada-mac', profileId: 'web', decision: 'declined', hash: V1, reason: 'no Xcode here', by: 'maya', at: 5 }] }));
  await type('Why', 'no Xcode here');
  await act(async () => buttons('Decline').at(-1)?.click());
  await settle();
  expect(rpc.machineDecision).toHaveBeenLastCalledWith({ machineId: 'ada-mac', profileId: 'web', hash: V1, decision: 'declined', reason: 'no Xcode here' });
  expect(rpc.proofs.at(-1)).toBeNull();
  await click('Done');
  expect(document.querySelector('[data-profile-state="ada-mac:web"]')?.textContent).toContain('Declined by Maya: no Xcode here');
});

it('lets an Admin create a profile and save a new version with a passkey that names its content, which approves it for team machines', async () => {
  rpc.save.mockResolvedValue(ok(LIBRARY));
  await render(null);
  await click('New profile');
  await click('Continue');
  expect(document.body.querySelector('[data-flow-error]')?.textContent).toBe('Name the profile.');
  await type('Name', 'iOS');
  await type('Label', 'Xcode');
  await type('Command (exits 0 when present)', 'xcodebuild -version');
  await type('Setup script', 'xcodebuild -downloadPlatform iOS');
  await click('Continue');
  expect(document.body.textContent).toContain('Saving approves this version for team machines');
  const created = await machineProfileHash({ checks: [{ label: 'Xcode', command: 'xcodebuild -version', install: '' }], setup: 'xcodebuild -downloadPlatform iOS', teardown: '' });
  await click('Create with passkey');
  expect(stepUps.requested.at(-1)).toEqual({ purpose: 'machine-profile.approve', targets: ['profile', 'new:iOS', created] });
  expect(rpc.save).toHaveBeenLastCalledWith({ name: 'iOS', summary: '', image: null, note: '', checks: [{ label: 'Xcode', command: 'xcodebuild -version', install: '' }], setup: 'xcodebuild -downloadPlatform iOS', teardown: '', hash: created });
  expect(rpc.proofs.at(-1)).toBe(`machine-profile.approve:profile/new:iOS/${created}:passkey`);
  await click('Done');
  await click('New version');
  await type('Setup script', 'mise use -g bun@1.3');
  await type('What changed', 'bun 1.3');
  await click('Continue');
  await click('Save with passkey');
  const v2 = await machineProfileHash({ checks: CHECKS, setup: 'mise use -g bun@1.3', teardown: '' });
  expect(rpc.save).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'web', expected: 1, setup: 'mise use -g bun@1.3', note: 'bun 1.3', checks: CHECKS, hash: v2 }));
  expect(stepUps.requested.at(-1)).toEqual({ purpose: 'machine-profile.approve', targets: ['profile', 'web', v2] });
});

it('lets a Lead propose a version; the proposal is listed as waiting', async () => {
  rpc.propose.mockResolvedValue(ok({ ...LIBRARY, proposals: [proposal()] }));
  await render(RESOURCES_REFUSAL, true);
  expect(buttons('New profile')).toEqual([]);
  await click('Propose a version');
  await type('Setup script', 'mise use -g python@3.12');
  await type('What changed', 'Python too');
  await click('Propose');
  expect(rpc.propose).toHaveBeenLastCalledWith({ profileId: 'web', base: 1, name: 'Web', summary: 'bun, gh', image: null, note: 'Python too', checks: CHECKS, setup: 'mise use -g python@3.12', teardown: '' });
  expect(stepUps.requested).toEqual([]);
  // Closing reads the library again.
  rpc.list.mockResolvedValue(ok({ ...LIBRARY, proposals: [proposal()] }));
  await click('Done');
  expect(document.querySelector('[data-proposal="p-1"]')?.textContent).toContain('Waiting');
  // A Lead does not decide.
  expect(buttons('Review')).toEqual([]);
});

it('lets an Admin approve a stale proposal against the current version with a passkey, or decline it with a reason', async () => {
  const V3 = `sha256:${'c'.repeat(64)}`;
  const current = { ...WEB, versions: [{ ...WEB.versions[0]!, n: 2, hash: V3 }, WEB.versions[0]!] };
  rpc.list.mockResolvedValue(ok({ ...LIBRARY, profiles: [current], teamApprovals: [], proposals: [proposal()] }));
  rpc.approve.mockResolvedValue(ok({ ...LIBRARY, proposals: [proposal({ status: 'approved', decidedBy: 'maya', decidedAt: 4 })] }));
  await render(null);
  expect(document.querySelector('[data-profile="web"]')?.textContent).toContain('Not approved for team machines');
  expect(document.body.textContent).toContain('Proposed by Theo · Python too · Version 2 is current: it is reviewed against that version');
  await click('Review');
  expect(document.body.textContent).toContain('Version 2 was saved after this was proposed');
  expect(document.body.textContent).toContain('mise use -g python@3.12');
  await click('Approve against version 2');
  expect(stepUps.requested.at(-1)).toEqual({ purpose: 'machine-profile.approve', targets: ['proposal', 'p-1', V2] });
  expect(rpc.approve).toHaveBeenLastCalledWith({ proposalId: 'p-1', hash: V2, against: 2 });
  expect(rpc.proofs.at(-1)).toBe(`machine-profile.approve:proposal/p-1/${V2}:passkey`);
  expect(document.body.textContent).toContain('Saved as version 3 of Web');
  await click('Done');
  expect(document.querySelector('[data-proposal="p-1"]')?.textContent).toContain('Approved');

  rpc.list.mockResolvedValue(ok({ ...LIBRARY, proposals: [proposal()] }));
  rpc.decline.mockResolvedValue(ok({ ...LIBRARY, proposals: [proposal({ status: 'declined', decidedBy: 'maya', decidedAt: 5, reason: 'Every project still needs bun' })] }));
  await act(() => root.unmount());
  root = createRoot(container);
  await render(null);
  await click('Review');
  await click('Decline…');
  await click('Decline');
  expect(document.body.querySelector('[data-flow-error]')?.textContent).toBe('Say why, in a line: Theo is told.');
  expect(rpc.decline).not.toHaveBeenCalled();
  await type('Why decline it', 'Every project still needs bun');
  await click('Decline');
  expect(rpc.decline).toHaveBeenLastCalledWith({ proposalId: 'p-1', reason: 'Every project still needs bun' });
  await click('Done');
  expect(document.querySelector('[data-proposal="p-1"]')?.textContent).toContain('Declined');
  expect(document.body.textContent).toContain('Declined by Maya: Every project still needs bun');
});

it('lets an Admin approve for team machines a version saved before saves approved it', async () => {
  rpc.list.mockResolvedValue(ok({ ...LIBRARY, teamApprovals: [] }));
  rpc.approveForTeam.mockResolvedValue(ok(LIBRARY));
  await render(null);
  await click('Approve for team machines');
  await click('Approve with passkey');
  expect(stepUps.requested.at(-1)).toEqual({ purpose: 'machine-profile.approve', targets: ['profile', 'web', V1] });
  expect(rpc.approveForTeam).toHaveBeenLastCalledWith({ id: 'web', hash: V1 });
  await click('Done');
  expect(document.querySelector('[data-profile="web"]')?.textContent).toContain('Approved for team machines');
  expect(buttons('Approve for team machines')).toEqual([]);
});
