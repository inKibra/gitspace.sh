// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkspaceDataValue, WorkspaceDataView } from '@gitspace/protocol/workspace-data';
import { DataSurface, dataDifferences } from './DataSurface.js';

let container: HTMLDivElement;
let root: Root;
Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const minutes = (n: number): number => Date.now() - n * 60_000;
const checks = { kind: 'automation', automationId: 'a', name: 'Oven checks' } as const;
const maya = { kind: 'agent', name: null, person: 'Maya' } as const;
const ovens: WorkspaceDataValue = {
  name: 'ovens', value: { four: { degrees: 164 }, one: 230 }, revision: 7, writtenAt: minutes(1), writtenBy: checks, changedAt: minutes(120), changedBy: checks,
  before: { value: { four: { degrees: 229 }, one: 230 }, at: minutes(300), by: maya },
};
const view: WorkspaceDataView = {
  values: [ovens, { name: 'tonight', value: 7, revision: 1, writtenAt: minutes(3), writtenBy: maya, changedAt: minutes(3), changedBy: maya, before: null }],
  writes: [{ id: 2, name: 'ovens', at: minutes(1), by: checks, did: 'same' }], bytes: 30,
};
const button = (name: string) => [...container.querySelectorAll('button')].find((entry) => entry.textContent?.includes(name));

it('says on a value’s line what changed, who changed it and when, with nothing opened', async () => {
  await act(async () => root.render(<DataSurface data={view} />));
  expect([...container.querySelectorAll('[aria-label="Values"] button')].map((line) => line.textContent)).toEqual([
    'ovensfour.degrees 229 → 164Oven checks · 2h ago', 'tonightnew 7Agent, for Maya · 3m ago',
  ]);
  await act(async () => button('ovens')?.click());
  expect(container.textContent).toContain('Written again 1m ago by Oven checks, the same.');
  expect(container.textContent).toContain('Before, from Agent, for Maya · 5h ago');
  expect(button('Put back')).toBeUndefined();
});

it('puts back what a value was at the revision shown, and says why it could not', async () => {
  const putBack = vi.fn(async (_name: string, _revision: number) => { throw new Error('ovens changed since you opened it'); });
  await act(async () => root.render(<DataSurface data={view} onPutBack={putBack} />));
  await act(async () => button('ovens')?.click());
  await act(async () => button('Put back')?.click());
  expect(putBack).toHaveBeenCalledWith('ovens', 7);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('ovens changed since you opened it');
});

it('names the parts that differ, those that came and those that went', () => {
  expect(dataDifferences({ a: 1, list: [1, 2] }, { b: null, list: [1, 3, 4] })).toEqual([
    { path: 'a', before: '1', after: null }, { path: 'list.1', before: '2', after: '3' }, { path: 'list.2', before: null, after: '4' }, { path: 'b', before: null, after: 'null' },
  ]);
  expect(dataDifferences(5, { a: 1 })).toEqual([{ path: '', before: '5', after: '{"a":1}' }]);
  expect(dataDifferences('x'.repeat(50) + 'a', 'x'.repeat(50) + 'b')).toHaveLength(1);
  expect(dataDifferences([1], [1])).toEqual([]);
});
