// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AddMachineServer, type AddMachineServerProps } from './AddMachineServer.js';

let container: HTMLDivElement;
let root: Root;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // happy-dom has no Web Animations; Base UI's dialogs ask for them.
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
const choice = (machineId: string) => document.body.querySelector<HTMLButtonElement>(`[data-machine-choice="${machineId}"]`);
async function type(label: string, value: string) {
  // Field labels render their text twice (one copy reserves the bold width).
  const input = [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${label}`);
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const MACHINES = [
  { id: 'ledger-cloud-2', label: 'ledger-cloud-2', state: 'online', owner: null },
  { id: 'rinas-mac', label: 'Rina’s Mac', state: 'online', owner: 'p-rina' },
  { id: 'theos-mac', label: 'Theo’s Mac', state: 'online', owner: 'p-theo' },
] as const;
const TOOLS = [{ name: 'print_label', description: 'Print a product label' }, { name: 'printer_status', description: null }];
async function render(overrides: Partial<AddMachineServerProps>) {
  const props: AddMachineServerProps = {
    teamRefusal: null, viewerId: 'p-rina', machines: MACHINES, projects: [{ id: 'crumb', name: 'Crumb' }, { id: 'ledger', name: 'Ledger' }],
    onTest: vi.fn<AddMachineServerProps['onTest']>(async () => TOOLS), onCreate: vi.fn<AddMachineServerProps['onCreate']>(async () => undefined),
    onSetGrant: vi.fn<AddMachineServerProps['onSetGrant']>(async () => undefined), onClose: vi.fn(), ...overrides,
  };
  await act(() => root.render(<AddMachineServer {...props} />));
  return props;
}

it('adds a team server on a team machine: names it, tests it there, then turns it on in the projects picked', async () => {
  const props = await render({});
  expect(choice('theos-mac')).toBeNull();
  expect(choice('ledger-cloud-2')?.getAttribute('aria-checked')).toBe('true');
  await click(button('Continue'));
  await click(button('Continue'));
  expect(document.body.textContent).toContain('Name it: people pick it by this name');
  await type('Name', 'Label printer');
  await type('Command', '/usr/local/bin/label-printer-mcp');
  await type('Arguments', '--printer QL-820NWB');
  await click(button('Continue'));
  expect(button('Continue')?.disabled).toBe(true);
  await click(button('Start it and list its tools'));
  const draft = { id: 'label-printer', label: 'Label printer', enabled: true, target: { kind: 'machine', machineId: 'ledger-cloud-2' }, timeoutMs: 30_000,
    transport: { type: 'stdio', command: '/usr/local/bin/label-printer-mcp', args: ['--printer', 'QL-820NWB'], cwd: null, environment: [] } };
  expect(props.onTest).toHaveBeenCalledWith('team', draft);
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe('Started on ledger-cloud-2 · 2 tools');
  expect(document.body.textContent).toContain('print_label · Print a product label');
  await click(button('Continue'));
  await click([...document.body.querySelectorAll<HTMLElement>('[aria-labelledby]')].find((entry) => document.getElementById(entry.getAttribute('aria-labelledby') ?? '')?.textContent === 'Crumb'));
  await click(button('Add server'));
  expect(props.onCreate).toHaveBeenCalledWith('team', draft, undefined);
  expect(props.onSetGrant).toHaveBeenCalledWith('crumb', 'label-printer', false, true, 0, false);
  expect(props.onSetGrant).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain('On in Crumb: workspaces there get its 2 tools at their next turn');
});

it('keeps a Member to their own machines, and holds the next step until a test lists tools', async () => {
  const onTest = vi.fn<AddMachineServerProps['onTest']>(async () => { throw new Error('Unavailable: Rina’s Mac is offline'); });
  const props = await render({ teamRefusal: 'Your account role (Member) can’t manage team plugins and skills', onTest });
  expect(choice('ledger-cloud-2')?.disabled).toBe(true);
  expect(choice('rinas-mac')?.getAttribute('aria-checked')).toBe('true');
  await click(button('Continue'));
  await type('Name', 'iOS simulator');
  await click(document.body.querySelector<HTMLElement>('[role="radio"][aria-checked="false"]'));
  await type('Local URL', 'https://simulator.example/mcp');
  await click(button('Continue'));
  expect(document.body.textContent).toContain('A local URL on Rina’s Mac');
  await type('Local URL', 'http://127.0.0.1:8931/mcp');
  await click(button('Continue'));
  await click(button('Start it and list its tools'));
  expect(onTest).toHaveBeenCalledWith('personal', expect.objectContaining({ id: 'ios-simulator', target: { kind: 'machine', machineId: 'rinas-mac' }, transport: { type: 'http', url: 'http://127.0.0.1:8931/mcp', headers: [] } }));
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Unavailable: Rina’s Mac is offline');
  expect(button('Continue')?.disabled).toBe(true);
  expect(props.onCreate).not.toHaveBeenCalled();
});
