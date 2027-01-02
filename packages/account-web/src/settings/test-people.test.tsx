// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SIGN_IN_PROVIDERS, testPersonId, type SignInProvider, type SignInProviderId, type TestPeople as People, type TestPeopleChange } from '@gitspace/protocol/test-people';
import { OpenCreateWorkspaceContext } from '../GitSpaceShell.js';
import { TestPeople } from './test-people.js';

const rpc = vi.hoisted(() => ({ get: vi.fn(), change: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { projects: { testPeople: rpc } } }));

let held: People;
let root: Root;
let container: HTMLDivElement;
const line = { said: vi.fn(), failed: vi.fn() }, start = vi.fn();
function button(name: string): HTMLElement {
  const found = [...document.body.querySelectorAll<HTMLElement>('button, [role="switch"]')].findLast((entry) => (entry.getAttribute('aria-label') ?? (document.getElementById(entry.getAttribute('aria-labelledby') ?? '')?.textContent || entry.textContent?.trim())) === name);
  if (!found) throw new Error(`Missing ${name}`);
  return found;
}
const names = () => [...document.body.querySelectorAll('button')].map((entry) => entry.getAttribute('aria-label') ?? entry.textContent?.trim());
async function type(label: string, value: string) {
  const input = [...document.body.querySelectorAll('input')].find((entry) => entry.getAttribute('aria-label') === label || [...entry.labels ?? []].some((text) => text.textContent?.includes(label)));
  if (!input) throw new Error(`Missing field ${label}`);
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
const click = (name: string) => act(async () => button(name).click());
async function render(change: Partial<People> = {}) {
  held = { people: [], providers: SIGN_IN_PROVIDERS.map(({ id, on, names }) => ({ id, on, names })), mayChange: true, leads: ['Mina'], ...change };
  await act(async () => root.render(<OpenCreateWorkspaceContext.Provider value={start}><TestPeople project={{ id: 'alpha', name: 'Alpha' }} line={line} /></OpenCreateWorkspaceContext.Provider>));
}
const maya = { id: 'maya', name: 'Maya', role: 'Admin', email: null };
function provider(id: SignInProviderId): SignInProvider {
  const found = held.providers.find((entry) => entry.id === id);
  if (!found) throw new Error(`Missing ${id}`);
  return found;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.clearAllMocks();
  rpc.get.mockImplementation(async () => ({ status: 'ok', value: held }));
  rpc.change.mockImplementation(async ({ change }: { change: TestPeopleChange }) => {
    held = change.kind === 'add' ? { ...held, people: [...held.people, { id: testPersonId(change.name), name: change.name, role: change.role, email: null }] }
      : change.kind === 'remove' ? { ...held, people: held.people.filter(({ id }) => id !== change.id) }
      : { ...held, providers: held.providers.map((entry) => entry.id === change.id ? { id: change.id, on: change.on, names: change.names } : entry) };
    return { status: 'ok', value: held };
  });
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('adds the first person, from whom on apps ask the pretend Google, and no second of the same name', async () => {
  await render();
  expect(container.textContent).toContain('On once there is a test person.');
  await click('Add a person');
  await type('Name', 'Maya');
  await type('Role', 'Admin');
  await click('Add');
  expect(rpc.change).toHaveBeenCalledWith({ projectId: 'alpha', change: { kind: 'add', name: 'Maya', role: 'Admin' } });
  expect(document.body.querySelector('[data-flow]')).toBeNull();
  expect(container.textContent).toContain('GOOGLE_ISSUER');
  await click('Add a person');
  await type('Name', 'maya');
  expect(document.body.textContent).toContain('There is somebody of that name already.');
  expect(button('Add').hasAttribute('disabled')).toBe(true);
});

it('brings a removed person back, and turns the pretend Google off', async () => {
  await render({ people: [maya] });
  await click('Remove Maya');
  expect(held.people).toEqual([]);
  const [, undo] = line.said.mock.lastCall ?? [];
  await act(async () => undo());
  expect(held.people).toEqual([maya]);
  await click('Pretend Google');
  expect(provider('google').on).toBe(false);
  expect(container.textContent).not.toContain('GOOGLE_ISSUER');
});

it('turns another sign-in on, and has an agent read its address under the name the app knows', async () => {
  await render({ people: [maya] });
  expect(container.textContent).not.toContain('GITHUB_URL');
  await click('Pretend GitHub');
  const { names: given } = provider('github');
  expect(rpc.change).toHaveBeenLastCalledWith({ projectId: 'alpha', change: { kind: 'provider', id: 'github', on: true, names: given } });
  expect(container.textContent).toContain('GITHUB_URL');
  await click('Set up your app for GitHub…');
  await type('GitHub’s address', 'AUTH_GITHUB_URL');
  expect(document.body.textContent).toContain('enterprise: { baseUrl: process.env.AUTH_GITHUB_URL }');
  await click('Have an agent change it');
  expect(rpc.change).toHaveBeenLastCalledWith({ projectId: 'alpha', change: { kind: 'provider', id: 'github', on: true, names: { ...given, issuer: 'AUTH_GITHUB_URL' } } });
  expect(start).toHaveBeenCalledWith({ projectId: 'alpha', words: expect.objectContaining({ prompt: expect.stringContaining('AUTH_GITHUB_URL') }) });
  expect(provider('google').names.issuer).toBe('GOOGLE_ISSUER');
});

it('saves the names an app reads, and gives an agent the one line to change', async () => {
  await render({ people: [maya] });
  await click('Set up your app for Google…');
  await type('Google’s address', 'AUTH_GOOGLE_ISSUER');
  await click('Have an agent change it');
  expect(provider('google').names).toEqual({ id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET', issuer: 'AUTH_GOOGLE_ISSUER' });
  expect(start).toHaveBeenCalledWith({ projectId: 'alpha', words: expect.objectContaining({ prompt: expect.stringContaining('AUTH_GOOGLE_ISSUER') }) });
  expect(document.body.querySelector('[data-flow]')).toBeNull();
});

it('keeps the dialog open with the reason when a name is refused', async () => {
  await render({ people: [maya] });
  rpc.change.mockResolvedValueOnce({ status: 'error', error: new Error('PATH can’t be the name of a variable') });
  await click('Set up your app for Google…');
  await type('Client ID', 'PATH');
  await click('Have an agent change it');
  expect(line.failed).toHaveBeenCalledWith(expect.stringContaining('PATH can’t be the name of a variable'));
  expect(start).not.toHaveBeenCalled();
  expect(document.body.querySelector('[data-flow="app-names"]')).not.toBeNull();
});

it('shows a Member the people and gives them nothing to change', async () => {
  await render({ people: [maya], mayChange: false });
  expect(container.textContent).toContain('Maya');
  expect(names()).not.toContain('Add a person');
  expect(names()).not.toContain('Remove Maya');
  expect(names()).not.toContain('Set up your app for Google…');
});
