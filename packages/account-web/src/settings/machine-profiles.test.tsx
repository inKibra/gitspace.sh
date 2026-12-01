// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MachineProfiles } from './machine-profiles.js';

const rpc = vi.hoisted(() => ({ list: vi.fn(), save: vi.fn(), remove: vi.fn(), machines: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { machine: { profiles: { list: rpc.list, save: rpc.save, remove: rpc.remove } }, machines: rpc.machines } }));

const ok = <T,>(value: T) => ({ status: 'ok', value });
const V1 = `sha256:${'a'.repeat(64)}`;
const WEB = { id: 'web', name: 'Web', summary: 'bun, gh', image: null, createdBy: 'maya', versions: [{ n: 1, hash: V1, checks: [{ label: 'bun', command: 'bun --version', install: 'curl -fsSL https://bun.sh/install | bash' }], setup: 'curl -fsSL https://bun.sh/install | bash', teardown: 'rm -rf ~/.bun/install/cache', by: 'maya', at: 1, note: 'First version' }] };
const LIBRARY = { profiles: [WEB], readiness: [{ machineId: 'mini', profileId: 'web', versionHash: V1, state: 'ready', missing: [], checkedAt: 2 }, { machineId: 'box', profileId: 'web', versionHash: V1, state: 'missing', missing: ['bun'], checkedAt: 2 }] };
const RESOURCES_REFUSAL = 'Your account role (Member) can’t manage team machines and browsers';

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) mock.mockReset();
  rpc.list.mockResolvedValue(ok(LIBRARY));
  rpc.machines.mockResolvedValue(ok([{ id: 'mini', label: 'Mac mini', state: 'online' }, { id: 'box', label: 'Linux box', state: 'offline' }]));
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
async function render(refusal: string | null) {
  await act(async () => root.render(<MachineProfiles refusal={refusal} />));
  await settle();
}

it('shows a Member the library and each machine\'s readiness, with every change refused by their role', async () => {
  await render(RESOURCES_REFUSAL);
  expect(document.querySelector('[data-profile="web"]')?.textContent).toContain('Version 1');
  expect(document.body.textContent).toContain('bun, gh · Ready on 1 machine');
  for (const label of ['New profile', 'New version']) expect(buttons(label)[0]?.disabled, label).toBe(true);
  expect(document.querySelectorAll(`[data-refused="${RESOURCES_REFUSAL}"]`).length).toBe(3);
  await click('Show');
  const detail = document.querySelector('[data-profile-detail="web"]')?.textContent ?? '';
  expect(detail).toContain('bun --version');
  expect(detail).toContain('Mac mini: Ready');
  expect(detail).toContain('Linux box: Missing bun');
});

it('lets an Admin create a profile and save a new version of one at the version they opened', async () => {
  rpc.save.mockResolvedValue(ok(LIBRARY));
  await render(null);
  await click('New profile');
  await click('Create profile');
  expect(document.body.querySelector('[data-flow-error]')?.textContent).toBe('Name the profile.');
  await type('Name', 'iOS');
  await type('Label', 'Xcode');
  await type('Command (exits 0 when present)', 'xcodebuild -version');
  await type('Setup script', 'xcodebuild -downloadPlatform iOS');
  await click('Create profile');
  expect(rpc.save).toHaveBeenLastCalledWith({ name: 'iOS', summary: '', image: null, note: '', checks: [{ label: 'Xcode', command: 'xcodebuild -version', install: '' }], setup: 'xcodebuild -downloadPlatform iOS', teardown: '' });
  await click('Done');
  await click('New version');
  await type('Setup script', 'mise use -g bun@1.3');
  await type('What changed', 'bun 1.3');
  await click('Save version');
  expect(rpc.save).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'web', expected: 1, setup: 'mise use -g bun@1.3', note: 'bun 1.3', checks: WEB.versions[0]!.checks }));
});
