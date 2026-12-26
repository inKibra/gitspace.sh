// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import type { AgentPreferences } from '@gitspace/protocol';
import { AgentPreferencesPage, type AgentPreferencesApi } from './agent-preferences.js';

vi.mock('../rpc-client.js', () => ({ rpcClient: {} }));

const stamp = '2026-12-01T09:00:00.000Z';
const saved: AgentPreferences = { text: 'Answer tersely.', revision: 1, updatedAt: stamp, updatedBy: 'browser' };

let root: Root;
let container: HTMLDivElement;
let api: { [K in keyof AgentPreferencesApi]: Mock<AgentPreferencesApi[K]> };
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  api = {
    get: vi.fn(async () => saved),
    set: vi.fn(async (expectedRevision: number, text: string) => ({ status: 'saved' as const, value: { text, revision: expectedRevision + 1, updatedAt: stamp, updatedBy: 'browser' } })),
  };
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
async function open(owner: string | null = null): Promise<void> {
  await act(() => root.render(<AgentPreferencesPage api={api} owner={owner} heading={{ kicker: 'You', title: 'Agent preferences' }} />));
  await settle();
}
const area = () => document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Agent preferences"]');
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent?.trim() === text);
async function type(text: string): Promise<void> {
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(area(), text);
    area()?.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function click(element: HTMLElement | undefined): Promise<void> {
  if (!element) throw new Error('No such button');
  await act(() => element.click());
  await settle();
}

it('shows the saved text with its size, saves an edit at the revision it was opened at, and undoes it', async () => {
  await open();
  expect(area()?.value).toBe('Answer tersely.');
  expect(document.body.querySelector('[data-agent-preferences-count]')?.textContent).toBe('15 / 4,096 bytes · revision 1');
  expect(button('Save changes')?.disabled).toBe(true);
  await type('Answer tersely.\nAsk before renaming files.');
  await click(button('Save changes'));
  expect(api.set).toHaveBeenCalledWith(1, 'Answer tersely.\nAsk before renaming files.');
  expect(document.body.querySelector('[data-change-line]')?.textContent).toContain('Your agents read this from your next message.');
  expect(document.body.querySelector('[data-agent-preferences-count]')?.textContent).toContain('revision 2');
  await click(button('Undo'));
  expect(api.set).toHaveBeenLastCalledWith(2, 'Answer tersely.');
  expect(area()?.value).toBe('Answer tersely.');
});

it('says another save won, keeps the typed text, and loads the saved text on request', async () => {
  await open();
  api.set.mockResolvedValueOnce({ status: 'conflict', actual: 2 });
  await type('Use British spelling.');
  await click(button('Save changes'));
  expect(document.body.querySelector('[data-agent-preferences-conflict]')?.textContent).toContain('Someone saved your preferences since you opened them.They are at revision 2 now, and nothing of yours was saved.');
  expect(area()?.value).toBe('Use British spelling.');
  expect(button('Save changes')?.disabled).toBe(true);
  api.get.mockResolvedValueOnce({ ...saved, text: 'Answer in French.', revision: 2 });
  await click(button('Load the saved text'));
  expect(area()?.value).toBe('Answer in French.');
  expect(document.body.querySelector('[data-agent-preferences-conflict]')).toBeNull();
});

it('refuses secret-looking text before saving, naming its line', async () => {
  await open();
  await type(`Deploy with\n${['ghp', 'Z'.repeat(24)].join('_')}`);
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Line 2 looks like a secret value');
  expect(button('Save changes')?.disabled).toBe(true);
  expect(api.set).not.toHaveBeenCalled();
});

it('names a bot as the one whose preferences another save changed', async () => {
  await open('Release bot');
  api.set.mockResolvedValueOnce({ status: 'conflict', actual: 3 });
  await type('Write release notes in the past tense.');
  await click(button('Save changes'));
  expect(document.body.textContent).toContain('Someone saved Release bot’s preferences since you opened them.They are at revision 3 now');
  expect(document.body.textContent).toContain('Release bot’s sponsor, Owners and Admins see and change them.');
});
