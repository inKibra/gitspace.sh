// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ItemList, ListFilter, SidePanel, useOpenItem, type ListColumn } from './list.js';

interface Skill { id: string; name: string; uses: number }
const skills: Skill[] = [{ id: 'notes', name: 'release-notes', uses: 2 }, { id: 'pricing', name: 'pricing-rules', uses: 12 }];
const builtIn: Skill[] = [{ id: 'ui', name: 'gitspace-ui', uses: 7 }];
const columns: ListColumn<Skill>[] = [{ id: 'uses', label: 'Uses', width: 90, cell: (skill) => skill.uses, by: (skill) => skill.uses }];

function Page() {
  const { item, open, close } = useOpenItem();
  const shown = [...skills, ...builtIn].find((skill) => skill.id === item);
  return <>
    <ItemList label="Skills" columns={columns} groups={[{ title: 'Written by the team', items: skills }, { title: 'Built in', items: builtIn }]} openId={item} onOpen={open} />
    {shown ? <SidePanel id={shown.id} title={shown.name} onClose={close}>Used {shown.uses} times</SidePanel> : null}
  </>;
}

let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.history.replaceState(null, '', '/settings?page=skills');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(() => root.render(<Page />));
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const names = () => [...container.querySelectorAll('[data-item]')].map((row) => row.getAttribute('data-item'));
const panel = () => container.querySelector('[data-side-panel]')?.getAttribute('data-side-panel') ?? null;
const click = (selector: string) => act(() => container.querySelector<HTMLElement>(selector)?.click());

it('opens a row’s panel in the address with one step of history, and Escape gives the focus back to the row', async () => {
  const push = vi.spyOn(window.history, 'pushState');
  // happy-dom goes back later than the browser's own popstate; the page only needs the address and the event.
  const back = vi.spyOn(window.history, 'back').mockImplementation(() => { window.history.replaceState(null, '', '/settings?page=skills'); window.dispatchEvent(new PopStateEvent('popstate')); });
  await click('[data-item="notes"] button');
  expect([panel(), window.location.search]).toEqual(['notes', '?page=skills&item=notes']);
  expect(document.activeElement?.textContent).toBe('release-notes');
  // Moving to another row adds no step, so closing takes back the one that opened the first.
  await click('[data-item="ui"]');
  expect([panel(), push.mock.calls.length]).toEqual(['ui', 1]);
  await act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(back).toHaveBeenCalledOnce();
  expect(panel()).toBeNull();
  expect(document.activeElement?.id).toBe('row-ui');
});

it('stays on the page when a panel opened by its address closes', async () => {
  const back = vi.spyOn(window.history, 'back');
  await act(() => { window.history.replaceState(null, '', '/settings?page=skills&item=pricing'); window.dispatchEvent(new PopStateEvent('popstate')); });
  expect(panel()).toBe('pricing');
  await click('[aria-label="Close"]');
  expect(back).not.toHaveBeenCalled();
  expect([panel(), window.location.search]).toEqual([null, '?page=skills']);
});

it('sorts across the groups by a column up, then down, then as it was', async () => {
  const header = '[scope="col"]:nth-child(2) button';
  expect(names()).toEqual(['notes', 'pricing', 'ui']);
  await click(header);
  expect(names()).toEqual(['notes', 'ui', 'pricing']);
  await click(header);
  expect(names()).toEqual(['pricing', 'ui', 'notes']);
  await click(header);
  expect(names()).toEqual(['notes', 'pricing', 'ui']);
});

it('gives a group’s row the columns of the rows under it, on a wide list and on a narrow one', async () => {
  const state: ListColumn<Skill> = { id: 'state', label: 'State', width: 104, stays: true, cell: () => 'On' };
  for (const shown of [columns, [...columns, state], [state, ...columns]]) {
    await act(() => root.render(<ItemList label="Skills" columns={shown} groups={[{ title: 'Built in', items: builtIn }]} openId={null} onOpen={() => {}} />));
    const across = (row: string, narrow: boolean) => [...container.querySelectorAll<HTMLTableCellElement>(`${row} > *`)].filter((cell) => !narrow || !cell.className.includes('@max-[620px]:hidden')).reduce((sum, cell) => sum + cell.colSpan, 0);
    for (const narrow of [false, true]) expect(across('[data-list-group]', narrow), `${shown.map(({ id }) => id).join()} ${narrow ? 'narrow' : 'wide'}`).toBe(across('[data-item]', narrow));
  }
});

it('offers a filter once a list is long, and keeps it while one is typed', async () => {
  const filtered: boolean[] = [];
  for (const [rows, value] of [[10, ''], [11, ''], [3, 'menu']] as const) {
    await act(() => root.render(<ListFilter rows={rows} value={value} onChange={() => {}} label="Filter skills" />));
    filtered.push(container.querySelector('input') !== null);
  }
  expect(filtered).toEqual([false, true, true]);
});
