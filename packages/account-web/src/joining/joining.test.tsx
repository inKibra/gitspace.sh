// @vitest-environment happy-dom
import type { Joining } from '@gitspace/protocol/onboarding';
import type { SettingsNeed } from '@gitspace/protocol/needs-you';
import type { UserSettings } from '@gitspace/protocol';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InboxSourcesContext } from '../inbox/data.js';
import type { InboxSources } from '../inbox/model.js';
import { JoiningPage } from './JoiningPage.js';
import { LoginCard } from './LoginCard.js';

const server = vi.hoisted(() => ({ view: null as unknown, joining: [] as unknown[], saved: [] as unknown[] }));
vi.mock('../settings/own-providers.js', () => ({ OwnProviders: () => <p>Providers</p>, AskTheTeam: ({ owner }: { owner: string }) => <p>Ask {owner}</p> }));
vi.mock('../rpc-client.js', () => {
  const ok = (value: unknown) => ({ status: 'ok', value });
  return { rpcClient: {
    settings: { joining: { set: async (change: unknown) => { server.joining.push(change); return ok({}); } }, update: async (input: unknown) => { server.saved.push(input); return ok({}); } },
    github: { person: { get: async () => ok({ login: null, source: null, tokens: [], appName: 'Riverbend' }) } },
    needsYou: { list: async () => ok({}) },
  } };
});
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => ({ accountRole: 'member', principalId: 'p-mina', owner: { principalId: 'p-maya', name: 'Maya' }, team: 'Riverbend Bakery' }),
  useSynchronizedResource: () => ({ value: server.view, transportError: null, refetch: async () => undefined }),
}));

const page = (id: string, must: boolean, done: boolean) => ({ id, must, done, own: null });
const style = { id: 'own-style', kind: 'step' as const, title: 'Read our style guide', text: 'How we name things', link: 'https://riverbend.example/style', for: { kind: 'everybody' as const }, by: { principalId: 'p-theo', name: 'Theo' } };
const view: Joining = { pages: [page('you', true, false), page('github', false, false), page('inference', true, false), { id: style.id, must: true, done: false, own: style }, page('ready', false, true)], at: 'you', workspace: { projectId: 'store', workspaceId: 'front' }, asked: false, works: true, starts: true };
const settings = { version: 1, revision: 3, onboardingComplete: true, profile: { displayName: '', handle: null }, git: { authorName: '', authorEmail: '' }, defaults: { appearance: 'system', enterAction: 'queue', machineId: null }, updatedAt: '', updatedBy: '' } satisfies UserSettings;

let root: Root, container: HTMLDivElement;
const onDone = vi.fn(), onSettings = vi.fn(async () => undefined);
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  Object.assign(server, { view, joining: [], saved: [] });
  onDone.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
const draw = (node: ReactNode) => act(async () => root.render(node));
const show = () => draw(<JoiningPage settings={settings} projects={[{ id: 'store', name: 'Storefront' }]} creates onSettings={onSettings} onDone={onDone} />);
const button = (name: string) => [...container.querySelectorAll('button')].find((found) => found.textContent?.trim() === name);
const press = (name: string) => act(async () => { button(name)?.click(); });
const at = () => container.querySelector<HTMLElement>('[data-joining]')?.dataset.joining;
const type = (input: HTMLInputElement | null, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input?.dispatchEvent(new Event('input', { bubbles: true }));
});

it('goes page by page, saves what was typed, lets a suggested page be skipped and a Must not', async () => {
  await show();
  expect([at(), button('Next')?.disabled, button('Skip for now')]).toEqual(['you', true, undefined]);
  await type(container.querySelector('input'), 'Mina Okafor');
  await press('Next');
  expect(server.saved).toEqual([expect.objectContaining({ expectedRevision: 3, profile: { displayName: 'Mina Okafor', handle: null } })]);
  expect([at(), container.textContent?.includes('Connect GitHub')]).toEqual(['github', true]);
  await press('Skip for now');
  expect([at(), button('Next')?.disabled, container.textContent?.includes('Maya asks you for this one.')]).toEqual(['inference', true, true]);
  expect(server.joining).toEqual([{ kind: 'at', page: 'github' }, { kind: 'at', page: 'inference' }]);
});

it('opens where they were, and takes their word for a step of the team’s own', async () => {
  server.view = { ...view, at: style.id };
  await show();
  expect(container.textContent).toContain('How we name things. Theo asks you to do this.');
  expect(button('Next')?.disabled).toBe(true);
  await act(async () => container.querySelector<HTMLInputElement>('input[type=checkbox]')?.click());
  expect(server.joining).toEqual([{ kind: 'tick', id: style.id, done: true }]);
  expect(button('Next')?.disabled).toBe(false);
});

it('ends with the workspace they were given or one of their own, and names what they skipped', async () => {
  server.view = { ...view, at: 'ready' };
  await show();
  expect(container.textContent).toContain('You skipped “Your git”. You find it in the square');
  await act(async () => { [...container.querySelectorAll('button')].find((found) => found.textContent?.startsWith('Go to the workspace'))?.click(); });
  expect(server.joining).toEqual([{ kind: 'finish' }]);
  expect(onDone).toHaveBeenCalledWith({ kind: 'workspace', projectId: 'store', workspaceId: 'front' });
});

const need = (id: string, page: SettingsNeed['page'] = 'my-inference'): SettingsNeed => ({ id, page, item: null, projectIds: ['store'], since: null, title: '', text: '', note: null, action: { label: 'Connect…', does: 'read' }, more: null, ask: null, waitsFor: null, workspace: null });
it('shows the login where a run ended for want of one, and runs it again once that is there', async () => {
  const onContinue = vi.fn();
  const card = (rows: readonly SettingsNeed[], failure: string | null) => draw(<InboxSourcesContext.Provider value={{ needsYou: { items: [], notices: [], settings: rows, unread: [] } } as unknown as InboxSources}>
    <LoginCard projectId="store" projectName="Storefront" failure={failure} onContinue={onContinue} /></InboxSourcesContext.Provider>);
  const shown = () => container.querySelector('[data-login-card]')?.textContent ?? null;
  await card([need('connect:claude')], null);
  expect(shown()).toBeNull();
  // Another failure, with nothing missing, is not this card's, and is not run again.
  await card([], 'The machine went away');
  await card([need('account:a1')], 'The machine went away');
  expect([shown(), onContinue.mock.calls.length]).toEqual([null, 0]);
  await card([need('connect:claude')], 'No model was available.');
  expect(shown()).toContain('Your agent has no login yet');
  expect(shown()).toContain('Ask Maya');
  await card([], 'No model was available.');
  await card([], 'No model was available.');
  expect([shown(), onContinue.mock.calls.length]).toEqual([null, 1]);
  await card([need('account:a1')], 'No Claude account could be used. Sign it in again');
  expect(shown()).toContain('Your login ended');
});
