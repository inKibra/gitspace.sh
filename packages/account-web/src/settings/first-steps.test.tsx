// @vitest-environment happy-dom
import type { FirstStepsView, FirstStepView } from '@gitspace/protocol/first-steps';
import { act, useReducer } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { settingsPageFromLocation } from '../routes.js';
import { FirstRun, FirstStepsPage, FirstStepsProvider, KeepCommitAuthor, StepDone } from './first-steps.js';

const server = vi.hoisted(() => {
  const state: { view: unknown; reads: number; set: (input: unknown) => Promise<unknown> } = { view: null, reads: 0, set: async () => ({ status: 'ok', value: null }) };
  return state;
});
const set = vi.hoisted(() => vi.fn());
vi.mock('../rpc-client.js', () => ({ rpcClient: { settings: { steps: { set } } } }));
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => ({ principalId: 'maya', accountRole: 'owner', owner: { principalId: 'maya', name: 'Crumb & Co' } }),
  useSynchronizedResource: () => {
    const [, redraw] = useReducer((count: number) => count + 1, 0);
    return { value: server.view, transportError: null, refetch: async () => { server.reads += 1; redraw(); } };
  },
}));

const step = (id: FirstStepView['id'], changes: Partial<FirstStepView> = {}): FirstStepView => ({ id, whose: 'yours', done: false, optional: false, about: null, ...changes });
const invited: FirstStepsView = { code: true, machine: 'Build box', steps: [step('git'), step('passkey', { done: true }), step('chrome', { optional: true })] };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  Object.assign(server, { view: invited, reads: 0 });
  set.mockReset().mockResolvedValue({ status: 'ok', value: null });
  window.sessionStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let round = 0; round < 5; round += 1) await Promise.resolve(); });
/** Settings at the address: the list, or a page under what heads it. */
async function show(address: string) {
  window.history.replaceState(null, '', address);
  function Shown() {
    const [, redraw] = useReducer((count: number) => count + 1, 0);
    const page = settingsPageFromLocation(window.location);
    follow = redraw;
    return <FirstStepsProvider page={page}>{page === 'start' ? <FirstStepsPage heading={{ kicker: 'Settings', title: 'First steps' }} /> : <><StepDone page={page} /><KeepCommitAuthor /></>}</FirstStepsProvider>;
  }
  await act(() => root.render(<Shown />));
  await settle();
}
let follow: () => void = () => undefined;
const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
async function press(name: string) {
  const found = button(name);
  if (!found) throw new Error(`No button ${name}`);
  await act(() => { found.click(); });
  await settle();
  await act(() => follow());
}

it('opens a step’s page at its part, reads the list again while it is under way, and leads back once it is done', async () => {
  vi.useFakeTimers();
  await show('/settings?page=start');
  expect([...container.querySelectorAll('[data-step]')].map((row) => row.textContent)).toEqual([
    'Check the name and email on your commitsAgents commit as youOpen', 'Add a passkeyYour fingerprint, face or a security key, so you can approve what agents ask forDone',
    'Optional: Let agents use your own ChromeOn your computer. Agents have a cloud browser without itOpen',
  ]);
  expect(container.textContent).toContain('You don’t need to add a machine. Your team’s Build box runs your work.');
  await press('Open: Check the name and email on your commits');
  expect(window.location.search).toBe('?page=profile&part=git');
  expect(button('Back to your steps')).toBeUndefined();
  const before = server.reads;
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(server.reads).toBe(before + 1);
  server.view = { ...invited, steps: invited.steps.map((entry) => entry.id === 'git' ? { ...entry, done: true } : entry) };
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  const after = server.reads;
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(server.reads).toBe(after);
  await press('Back to your steps');
  expect(window.location.search).toBe('?page=start');
});

it('says so when the last step is done, and says nothing on another page', async () => {
  window.sessionStorage.setItem('gitspace.first-step', 'plugin');
  server.view = null;
  await show('/settings?page=my-skills');
  expect(container.textContent).toBe('');
  await act(() => root.unmount());
  root = createRoot(container);
  await show('/settings?page=my-plugins');
  expect(container.querySelector('[role="status"]')?.textContent).toBe('Done. That was the last step.');
  expect(button('Go to Needs you')).toBeDefined();
});

it('takes the commit author as it is only when the person says so', async () => {
  await show('/settings?page=profile');
  expect(set).not.toHaveBeenCalled();
  await press('It’s right as it is');
  expect(set).toHaveBeenCalledExactlyOnceWith({ kind: 'keep', step: 'git' });
});

it('gives the team’s first Owner two groups, finishes once only optional steps are left, and goes to Needs you', async () => {
  server.view = { code: true, machine: null, steps: [step('name', { whose: 'team', done: true }), step('invite', { whose: 'team', optional: true }), step('passkey', { done: true })] };
  await show('/settings?page=start');
  expect(container.querySelector('h1')?.textContent).toBe('Set up Crumb & Co');
  expect([...container.querySelectorAll('h2')].map((title) => title.textContent)).toEqual(['For the team', 'For you']);
  expect(button('Dismiss')).toBeUndefined();
  set.mockImplementation(async () => { server.view = null; return { status: 'ok', value: null }; });
  await press('Finish');
  expect(set).toHaveBeenCalledExactlyOnceWith({ kind: 'dismiss' });
  expect(window.location.search).toBe('?page=needs');
});

it('begins the steps on the first run, and may go on without the team’s own project', async () => {
  const prepare = vi.fn(async () => { throw new Error('GitHub is not answering'); }), begun = vi.fn(async () => undefined);
  await act(() => root.render(<FirstRun onPrepare={prepare} onBegun={begun} />));
  await settle();
  expect(container.textContent).toContain('GitHub is not answering');
  expect(set).not.toHaveBeenCalled();
  await press('Go on without it');
  expect(set).toHaveBeenCalledExactlyOnceWith({ kind: 'begin' });
  expect(begun).toHaveBeenCalledOnce();
  expect(prepare).toHaveBeenCalledOnce();
});
