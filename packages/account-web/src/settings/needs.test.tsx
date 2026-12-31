// @vitest-environment happy-dom
import type { SettingsNeed } from '@gitspace/protocol/needs-you';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InboxSourcesContext } from '../inbox/index.js';
import type { InboxSources } from '../inbox/model.js';
import { NeedsBand, NeedsYouPage, useNeedAction } from './needs.js';

const rpc = vi.hoisted(() => ({ save: vi.fn(), refresh: vi.fn(), read: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { secrets: { personal: { set: rpc.save } } }, stepUpRpcClient: vi.fn() }));
vi.mock('../SynchronizationProvider.js', () => ({ useSynchronizationOwner: () => ({ channel: () => ({ refresh: rpc.refresh }) }), useSynchronizedResource: rpc.read, useAccountDirectorySnapshot: vi.fn(), useViewer: vi.fn() }));

const projects = [{ id: 'riverbend', name: 'Riverbend Bakery' }, { id: 'storefront', name: 'Storefront' }, { id: 'ovens', name: 'Oven Ops' }];
const need = (id: string, changes: Partial<SettingsNeed> = {}): SettingsNeed => ({ id, page: 'secrets', item: null, projectIds: null, since: null, title: id, text: 'It waits.', note: null, action: { label: 'Open…', does: 'read' }, more: null, ask: null, waitsFor: null, workspace: null, ...changes });
const own = need('Add your OVEN_TOKEN', { page: 'my-secrets', item: 'mine:riverbend:OVEN_TOKEN', projectIds: ['riverbend'], action: { label: 'Save', does: 'mine' }, more: { label: 'I don’t have one: ask Theo…', does: 'none' }, ask: { projectId: 'riverbend', name: 'OVEN_TOKEN' } });

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  for (const mock of Object.values(rpc)) mock.mockReset();
  rpc.read.mockReturnValue({ value: {} });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 3; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
/** The page Needs you, or `page`'s band, over `rows`; answers what replaces them. */
async function show(rows: readonly SettingsNeed[], page: 'needs' | 'secrets' | 'my-secrets', address = '', unread: InboxSources['needsYou']['unread'] = []): Promise<(rows: readonly SettingsNeed[]) => void> {
  window.history.replaceState(null, '', `/settings?page=${page}${address}`);
  let replace: (next: readonly SettingsNeed[]) => void = () => undefined;
  function Held() {
    const [now, setNow] = useState(rows);
    replace = setNow;
    const sources: InboxSources = { rows: [], directory: null, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer: 'theo', managesStorage: true, sponsors: new Map(), needsYou: { items: [], notices: [], settings: now, unread }, waits: null, reviews: [] };
    return <InboxSourcesContext.Provider value={sources}>{page === 'needs' ? <NeedsYouPage heading={{ kicker: 'Settings', title: 'Needs you' }} projects={projects} /> : <NeedsBand page={page} projects={projects} />}</InboxSourcesContext.Provider>;
  }
  await act(() => root.render(<Held />));
  await settle();
  return (next) => replace(next);
}
const region = (label: string) => container.querySelector<HTMLElement>(`section[aria-label="${label}"]`);
const titles = (label: string) => [...region(label)?.querySelectorAll('[data-need]') ?? []].map((row) => row.getAttribute('data-need'));
const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
async function press(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => { element.focus(); element.click(); });
  await settle();
}

it('heads a page with its own rows only: what waits for somebody else is gray and uncounted, and other projects’ are a number with a way there', async () => {
  const rows = [need('Mina has no OVEN_TOKEN', { projectIds: ['riverbend'] }), need('Sam has no TILL_KEY', { projectIds: ['storefront'] }), need('Build box is blocked', { page: 'machines' }), need('Your NPM_TOKEN', { projectIds: ['riverbend'], waitsFor: 'Theo' })];
  await show(rows, 'secrets', '&for=riverbend');
  expect(region('Needs you')?.querySelector('h2')?.textContent).toBe('Needs you · 1');
  expect(titles('Needs you')).toEqual(['Mina has no OVEN_TOKEN']);
  expect(titles('Waiting for others')).toEqual(['Your NPM_TOKEN']);
  expect(region('Needs you')?.textContent).toContain('1 more needs you in other projects.');
  await press(button('Show'));
  expect(titles('Needs you')).toEqual(['Mina has no OVEN_TOKEN', 'Sam has no TILL_KEY']);
  expect(window.location.search).toBe('?page=secrets');
});

it('draws nothing over a page where nothing waits', async () => {
  await show([need('Build box is blocked', { page: 'machines' })], 'secrets');
  expect(container.innerHTML).toBe('');
});

it('lists every page’s rows with where each belongs, and says when there are none, or when some could not be read', async () => {
  const replace = await show([need('Mina has no OVEN_TOKEN', { projectIds: ['riverbend', 'storefront'] }), need('Sign in to Ledger', { page: 'plugins', projectIds: ['riverbend', 'storefront', 'ovens'] }), need('Is this install yours?', { page: 'github' })], 'needs');
  const places = [...container.querySelectorAll('[data-need]')].map((row) => row.querySelectorAll('span')[1]?.textContent);
  expect(places).toEqual(['Riverbend Bakery and Storefront · Team secrets & values', '3 projects · Team plugins', 'GitHub']);
  expect(region('Needs you')?.querySelector('h2')?.textContent).toBe('3 items');
  await act(() => replace([]));
  expect(container.textContent).toContain('Nothing needs you.');
  await act(() => root.unmount());
  root = createRoot(container);
  await show([], 'needs', '', ['machines', 'GitHub']);
  expect(container.textContent).toContain('GitSpace couldn’t read what waits under machines, GitHub.');
  expect(container.textContent).not.toContain('Nothing needs you.');
  await press(button('Try again'));
  expect(rpc.refresh).toHaveBeenCalledOnce();
});

it('never says that nothing waits before the list is read, or when it can’t be', async () => {
  rpc.read.mockReturnValue({});
  await show([], 'needs');
  expect(container.textContent).toContain('Loading what needs you…');
  expect(container.textContent).not.toContain('Nothing needs you.');
  await act(() => root.unmount());
  root = createRoot(container);
  rpc.read.mockReturnValue({ transportError: new Error('The server response could not be read.') });
  await show([], 'needs');
  expect(container.textContent).toContain('GitSpace couldn’t read what waits for you.');
  expect(container.textContent).not.toContain('Nothing needs you.');
  await press(button('Try again'));
  expect(rpc.refresh).toHaveBeenCalledOnce();
});

it('saves the viewer’s own secret in its row, keeps it out of the page, and moves on to the next row', async () => {
  const next = need('Sign in to Ledger', { page: 'plugins' });
  const replace = await show([own, next], 'needs');
  rpc.refresh.mockImplementation(async () => { replace([next]); });
  const field = container.querySelector('input');
  expect(field?.type).toBe('password');
  await press(button('Save'));
  expect(container.textContent).toContain('Paste it here first.');
  expect(rpc.save).not.toHaveBeenCalled();
  rpc.save.mockResolvedValueOnce({ status: 'error', error: new Error('The project doesn’t ask holders for OVEN_TOKEN') }).mockResolvedValue({ status: 'ok', value: {} });
  await act(() => { if (field) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, 'made-up'); field?.dispatchEvent(new Event('input', { bubbles: true })); });
  await press(button('Save'));
  expect(container.querySelector('[data-need] [role="alert"]')?.textContent).toContain('doesn’t ask holders');
  await press(button('Save'));
  expect(rpc.save).toHaveBeenLastCalledWith({ projectId: 'riverbend', name: 'OVEN_TOKEN', value: 'made-up' });
  expect(container.querySelector('[data-change-line]')?.textContent).toBe('Your OVEN_TOKEN is saved. 1 left.');
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Open… Sign in to Ledger');
});

it('opens what a row asks for once its page is ready, then drops the word; a word no part knows opens nothing', async () => {
  const opened: string[] = [];
  function Page({ ready, knows }: { ready: boolean; knows: string }) {
    useNeedAction((does, item) => { if (does !== knows) return false; opened.push(`${does} ${item}`); return true; }, ready);
    return null;
  }
  await show([need('Build box is blocked', { page: 'machines', item: 'build-box', action: { label: 'Continue the change…', does: 'continue' } })], 'needs');
  await press(button('Continue the change… Build box is blocked'));
  expect(window.location.search).toBe('?page=machines&item=build-box&do=continue');
  await act(() => root.render(<Page ready={false} knows="continue" />));
  expect(opened).toEqual([]);
  await act(() => root.render(<><Page ready knows="approve" /><Page ready knows="continue" /></>));
  expect(opened).toEqual(['continue build-box']);
  expect(window.location.search).toBe('?page=machines&item=build-box');
});

it('opens the workspace a row is about', async () => {
  await show([need('Crumb cloud can’t go to sleep', { page: 'machines', item: 'crumb-cloud', workspace: { projectId: 'ovens', workspaceId: 'menu' }, action: { label: 'Open the workspace', does: 'workspace' }, more: { label: 'Destroy the machine…', does: 'destroy' } })], 'needs');
  await press(button('Open the workspace Crumb cloud can’t go to sleep'));
  const url = new URL(window.location.href);
  expect([url.pathname, url.searchParams.get('project'), url.searchParams.get('workspace'), url.searchParams.get('do')]).toEqual(['/', 'ovens', 'menu', null]);
});

it('leads a proposed site to its project’s own settings, and sites the viewer lacks to their list; a Chrome’s row leaves that list', async () => {
  await show([
    need('Sam proposes reviews.example', { page: 'project-sites', projectIds: ['riverbend'], item: 'reviews.example', action: { label: 'Decide…', does: 'site' } }),
    need('Two sites you don’t allow', { page: 'my-browsers', projectIds: ['riverbend'], item: 'riverbend', action: { label: 'Choose…', does: 'sites' } }),
    need('A Chrome answered', { page: 'my-browsers', item: 'laptop', action: { label: 'Check…', does: 'check' } }),
  ], 'needs');
  expect(container.querySelector('[data-need="Sam proposes reviews.example"]')?.textContent).toContain('Riverbend Bakery · Project settings › Sites');
  const at = () => Object.fromEntries(new URLSearchParams(window.location.search));
  await press(button('Choose… Two sites you don’t allow'));
  expect(at()).toEqual({ page: 'my-browsers', part: 'sites', item: 'riverbend', do: 'sites' });
  await press(button('Check… A Chrome answered'));
  expect(at()).toEqual({ page: 'my-browsers', item: 'laptop', do: 'check' });
  await press(button('Decide… Sam proposes reviews.example'));
  expect(at()).toEqual({ project: 'riverbend', page: 'sites', item: 'reviews.example', do: 'site' });
});
