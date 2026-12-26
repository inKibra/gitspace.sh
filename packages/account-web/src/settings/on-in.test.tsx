// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OnIn, onInText, placeOf, switchesOf, type Place } from './on-in.js';

const names = ['Riverbend Bakery', 'Oven Ops', 'Storefront', 'Menu board', 'Rota', 'Suppliers', 'Vans', 'Waste', 'Receipts', 'Allergens'];
const projects = names.map((name) => ({ id: name, name }));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const lines = () => [...container.querySelectorAll('[data-on-in]')].map((line) => line.getAttribute('data-on-in'));
const at = (project: string) => container.querySelector(`[data-on-in="${project}"] span:last-child`)?.textContent;
const pick = async (label: string, choice: string) => {
  await act(() => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)?.click());
  await act(() => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === choice)?.click());
};
function Grid({ start, fallback, onSet }: { start: Record<string, Place>; fallback?: Place; onSet?(project: string, place: Place | null): void }) {
  const [set, change] = useState(start);
  return <OnIn projects={projects} picked="Waste" setAt={(id) => set[id] ?? null} fallback={fallback} may={(id) => id !== 'Storefront'} everywhere={{ label: (count) => `Turn on in all ${count} projects`, onPick: () => undefined }}
    onSet={(id, place) => { onSet?.(id, place); change(({ [id]: _, ...rest }) => place === null ? rest : { ...rest, [id]: place }); }} />;
}

it('lists where it is on first, then the picked project, and holds that order while menus change', async () => {
  const onSet = vi.fn();
  await act(() => root.render(<Grid start={{ Storefront: 'workspaces', Vans: 'off', Rota: 'all' }} onSet={onSet} />));
  expect(lines()).toEqual(['Storefront', 'Rota', 'Vans', 'Waste', 'Riverbend Bakery', 'Oven Ops']);
  await pick('Rota', 'Off');
  expect(onSet).toHaveBeenLastCalledWith('Rota', 'off');
  expect(lines()).toEqual(['Storefront', 'Rota', 'Vans', 'Waste', 'Riverbend Bakery', 'Oven Ops']);
  await act(() => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Show 4 more, all off')?.click());
  expect(lines()).toHaveLength(10);
});

it('reads, and offers no menu, where the viewer may not change it', async () => {
  await act(() => root.render(<Grid start={{ Storefront: 'workspaces' }} />));
  expect(at('Storefront')).toBe('Workspaces only');
  expect(container.querySelector('[aria-label="Storefront"]')).toBeNull();
  expect(container.querySelector('[aria-label="Rota"]') ?? container.querySelector('[aria-label="Oven Ops"]')).not.toBeNull();
  expect(container.textContent).toContain('Turn on in all 9 projects');
});

it('follows the default where a project sets nothing, and can go back to it', async () => {
  const onSet = vi.fn();
  await act(() => root.render(<Grid start={{ 'Oven Ops': 'off' }} fallback="project" onSet={onSet} />));
  expect(at('Riverbend Bakery')).toContain('Default (Project agent only)');
  await pick('Oven Ops', 'Default (Project agent only)');
  expect(onSet).toHaveBeenLastCalledWith('Oven Ops', null);
});

it('keeps each menu’s two switches, and names where it is on', () => {
  expect((['all', 'project', 'workspaces', 'off'] as const).map((place) => placeOf(switchesOf(place)))).toEqual(['all', 'project', 'workspaces', 'off']);
  const three = projects.slice(0, 3);
  expect([[], names.slice(0, 1), names.slice(0, 2), names.slice(0, 3), ['Vans']].map((on) => onInText(three, new Set(on)))).toEqual(['Off', 'Riverbend Bakery', 'Riverbend Bakery +1', 'All projects', 'Off']);
});
