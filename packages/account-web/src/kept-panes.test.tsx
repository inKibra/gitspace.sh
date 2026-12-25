// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useKeptPanes, visitPane, type KeptPane } from './kept-panes.js';

let root: Root;
let container: HTMLDivElement;
const archived = new Set<string>();
function Panes({ workspaceId }: { workspaceId: string }) {
  const panes = useKeptPanes({ projectId: 'bakery', workspaceId }, (pane) => archived.has(pane.workspaceId ?? ''));
  return panes.map((pane) => <div key={pane.key} data-pane={pane.workspaceId} />);
}
const visit = (workspaceId: string) => act(async () => root.render(<Panes workspaceId={workspaceId} />));
const elements = () => new Map([...container.querySelectorAll('[data-pane]')].map((element) => [element.getAttribute('data-pane'), element]));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  archived.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('keeps four panes, and the least recently visited goes', () => {
  let panes: readonly KeptPane[] = [];
  for (const workspaceId of ['oven', 'till', 'stamps', 'menu', 'oven', 'rota']) panes = visitPane(panes, { projectId: 'bakery', workspaceId });
  expect(panes.map((pane) => pane.workspaceId)).toEqual(['rota', 'oven', 'menu', 'stamps']);
});

it('never moves a kept pane’s element when another one is shown, which would lose its scroll position', async () => {
  const moved: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) for (const node of record.removedNodes) if (node instanceof Element) moved.push(node.getAttribute('data-pane') ?? '');
  });
  await visit('till');
  await visit('oven');
  await visit('stamps');
  const before = elements();
  observer.observe(container, { childList: true });
  for (const workspaceId of ['till', 'stamps', 'oven', 'till']) await visit(workspaceId);
  expect(elements()).toEqual(before);
  expect(moved).toEqual([]);
  observer.disconnect();
});

it('drops a pane whose workspace is gone, though not the one on screen', async () => {
  await visit('till');
  await visit('oven');
  archived.add('till');
  await visit('oven');
  expect([...elements().keys()]).toEqual(['oven']);
  archived.add('oven');
  await visit('oven');
  expect([...elements().keys()]).toEqual(['oven']);
});
