// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectSite, ProjectSites } from '@gitspace/protocol/browser-sites';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { liveNotices } from '../live-notices.js';
import { ProjectSitesPage } from './project-sites.js';

const rpc = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), decide: vi.fn(), remove: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { projects: { sites: rpc } } }));
// The page's other half has its own test.
vi.mock('./test-people.js', () => ({ TestPeople: () => null }));

const site = (pattern: string, change: Partial<ProjectSite> = {}): ProjectSite => ({ pattern, level: 'read', app: false, by: 'Mina', proposed: false, ...change });
const START: ProjectSites = { sites: [site('staging.example', { level: 'full', app: true }), site('maps.example', { by: null }), site('reviews.example', { by: 'Sam', proposed: true })], mayAllow: true, leads: ['Mina'] };
let held: ProjectSites;
let root: Root;
let container: HTMLDivElement;
const ok = () => ({ status: 'ok', value: held });
/** The rows labelled `label`, within the section of the same page. */
const rows = (label: 'Allowed sites' | 'Proposed sites') => container.querySelector(`section [aria-label="${label}"]`)?.textContent ?? null;
const line = () => container.querySelector('[data-change-line]')?.textContent ?? '';
function button(name: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll('button')].find((entry) => entry.getAttribute('aria-label') === name || entry.textContent?.trim() === name);
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}
async function type(value: string) {
  const input = container.querySelector('form input');
  if (!input) throw new Error('No field for a site');
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
async function render(change: Partial<ProjectSites> = {}) {
  held = { ...START, ...change };
  await act(async () => root.render(<ProjectSitesPage project={{ id: 'alpha', name: 'Alpha' }} />));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.clearAllMocks();
  const without = (pattern: string) => held.sites.filter((entry) => entry.pattern !== pattern);
  rpc.get.mockImplementation(async () => ok());
  rpc.put.mockImplementation(async ({ pattern, level, app }: Pick<ProjectSite, 'pattern' | 'level' | 'app'>) => { held = { ...held, sites: [...without(pattern), site(pattern, { level, app, by: held.mayAllow ? 'Mina' : 'Sam', proposed: !held.mayAllow })] }; return ok(); });
  rpc.decide.mockImplementation(async ({ pattern, allow }: { pattern: string; allow: boolean }) => { held = { ...held, sites: allow ? held.sites.map((entry) => entry.pattern === pattern ? { ...entry, proposed: false } : entry) : without(pattern) }; return ok(); });
  rpc.remove.mockImplementation(async ({ pattern }: { pattern: string }) => { held = { ...held, sites: without(pattern) }; return ok(); });
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('marks the proposal a row of Needs you leads to, and decides nothing by itself', async () => {
  window.history.replaceState(null, '', '/settings?project=alpha&page=sites&item=reviews.example&do=site');
  await render();
  expect([...container.querySelectorAll('[data-open]')].map((entry) => entry.textContent?.includes('reviews.example'))).toEqual([true]);
  expect(window.location.search).toBe('?project=alpha&page=sites&item=reviews.example');
  expect(rpc.decide).not.toHaveBeenCalled();
  window.history.replaceState(null, '', '/settings?project=alpha&page=sites');
});

it('lets a Lead allow what somebody proposed, or decline it', async () => {
  await render();
  await act(async () => button('Allow reviews.example').click());
  expect(rpc.decide).toHaveBeenCalledWith({ projectId: 'alpha', pattern: 'reviews.example', allow: true });
  expect(rows('Proposed sites')).toBeNull();
  expect(rows('Allowed sites')).toContain('reviews.example');
  await act(() => root.unmount());
  root = createRoot(container);
  await render();
  await act(async () => button('Decline reviews.example').click());
  expect(rpc.decide).toHaveBeenLastCalledWith({ projectId: 'alpha', pattern: 'reviews.example', allow: false });
  expect(line()).toContain('is declined.');
});

it('changes a level without losing that the site is the project’s app, and puts a removed site back as it was', async () => {
  await render();
  await act(async () => button('What agents may do on staging.example').click());
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent?.includes('Look only'));
  await act(async () => option?.click());
  expect(rpc.put).toHaveBeenLastCalledWith({ projectId: 'alpha', pattern: 'staging.example', level: 'read', app: true });
  await act(async () => button('Undo').click());
  expect(rpc.put).toHaveBeenLastCalledWith({ projectId: 'alpha', pattern: 'staging.example', level: 'full', app: true });
  await act(async () => button('Remove staging.example').click());
  expect(rows('Allowed sites')).not.toContain('staging.example');
  await act(async () => button('Undo').click());
  expect(rpc.put).toHaveBeenLastCalledWith({ projectId: 'alpha', pattern: 'staging.example', level: 'full', app: true });
});

it('adds a pasted address as its host, only to look; refuses what is no site or is there already', async () => {
  await render();
  await type('https://Supplier.example/login');
  await act(async () => button('Add site').click());
  expect(rpc.put).toHaveBeenCalledWith({ projectId: 'alpha', pattern: 'supplier.example', level: 'read', app: false });
  expect(line()).toContain('supplier.example is allowed in Alpha.');
  rpc.put.mockClear();
  await type('two words');
  await act(async () => button('Add site').click());
  expect(container.querySelector('form [role="alert"]')?.textContent).toBe('Write a site as example.com or *.example.com');
  await type('maps.example');
  expect(button('Add site').disabled).toBe(true);
  expect(rpc.put).not.toHaveBeenCalled();
});

it('gives a Member no controls over the list, and a proposal that waits for the Lead', async () => {
  await render({ mayAllow: false });
  const names = [...container.querySelectorAll('button')].map((entry) => entry.getAttribute('aria-label') ?? entry.textContent?.trim());
  expect(names).toEqual(['Propose site']);
  expect(rows('Proposed sites')).toContain('Mina is asked.');
  await type('supplier.example');
  await act(async () => button('Propose site').click());
  expect(line()).toContain('You proposed supplier.example. Mina is asked to allow it.');
  expect(rows('Proposed sites')).toContain('supplier.example');
  expect(rows('Allowed sites')).not.toContain('supplier.example');
});

it('says why a change was refused and keeps the list, and follows changes made elsewhere', async () => {
  await render();
  rpc.remove.mockResolvedValueOnce({ status: 'error', error: new Error('Alpha is archived') });
  await act(async () => button('Remove maps.example').click());
  expect(line()).toContain('Alpha is archived');
  expect(rows('Allowed sites')).toContain('maps.example');
  held = { ...held, sites: [site('elsewhere.example')] };
  await act(async () => liveNotices.receive({ ...accountLiveKey('browsers'), version: 1 }));
  expect(rows('Allowed sites')).toContain('elsewhere.example');
  held = { ...held, sites: [] };
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(rows('Allowed sites')).not.toContain('elsewhere.example');
});
