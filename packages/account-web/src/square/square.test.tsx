// @vitest-environment happy-dom
import type { SquareChange, SquareStepView, SquareView } from '@gitspace/protocol/square';
import { SidebarProvider } from '@gitspace/ui';
import { act, useReducer } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deckOf, firstCard, named } from './deck.js';
import { NEWS } from './news.js';
import { Square } from './Square.js';
import { SquareEnd } from './SquareEnd.js';

const server = vi.hoisted((): { view: unknown; reads: number; changes: unknown[] } => ({ view: null, reads: 0, changes: [] }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { settings: { joining: { set: async (change: unknown) => { server.changes.push(change); return { status: 'ok', value: {} }; } }, square: { set: async (change: unknown) => { server.changes.push(change); return { status: 'ok', value: {} }; } } } } }));
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => ({ accountRole: 'member', principalId: 'p-mina' }),
  useSynchronizedResource: () => {
    const [, redraw] = useReducer((count: number) => count + 1, 0);
    return { value: server.view, refetch: async () => { server.reads += 1; redraw(); } };
  },
}));

const step = (id: SquareStepView['id'], done = false, about: string[] = []): SquareStepView => ({ id, done, about });
const newest = NEWS[0]?.at ?? null;
const seen: SquareView = { steps: [step('answer', true), step('inference', true, ['Claude subscription']), step('mcp'), step('skill')], own: [], tips: [], tipsOff: [], newsSince: newest, hidden: false };

let root: Root, container: HTMLDivElement;
const onCreate = vi.fn();
const size = (width: number, height = 900) => { Object.assign(window, { innerWidth: width, innerHeight: height }); window.dispatchEvent(new Event('resize')); };
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: Date.parse(newest ?? '') + 60_000, toFake: ['Date'] });
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  Object.assign(server, { view: seen, reads: 0, changes: [] });
  onCreate.mockReset();
  window.history.replaceState(null, '', '/board');
  // Happy DOM answers media queries for a window of its own size.
  vi.stubGlobal('matchMedia', (query: string) => { const most = /max-width:\s*([\d.]+)px/u.exec(query)?.[1]; return Object.assign(new EventTarget(), { matches: most === undefined || window.innerWidth <= Number(most), media: query }); });
  size(1440);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(() => root.unmount()); document.body.innerHTML = ''; vi.useRealTimers(); vi.unstubAllGlobals(); });
const show = (props: { settingsOpen?: boolean; free?: boolean; list?: boolean } = {}) => act(async () => {
  root.render(<SidebarProvider persist={false} width="19rem"><Square settingsOpen={props.settingsOpen ?? false} free={props.free ?? true} onCreate={onCreate} />{props.list ? <main><SquareEnd /></main> : null}</SidebarProvider>);
});
const square = () => container.querySelector<HTMLElement>('[data-square]');
const press = (name: string) => act(async () => { [...container.querySelectorAll('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === name)?.click(); });
const room = () => document.documentElement.style.getPropertyValue('--square-room');

it('opens at the first step that is not done, and goes through what is done, the rest and the tips', async () => {
  await show();
  expect(square()?.dataset.square).toBe('mcp');
  expect(square()?.textContent).toContain('claude mcp add --scope user --transport http gitspace');
  await press('Prev');
  expect(square()?.textContent).toContain('Claude subscription');
  await press('Prev');
  expect([square()?.dataset.square, square()?.textContent?.includes('1 of ')]).toEqual(['answer', true]);
  for (let i = 0; i < 4; i += 1) await press('Next');
  expect(square()?.dataset.square).toMatch(/^tip:/u);
});

it('stays at the card in front when a step before it comes or goes', async () => {
  await show();
  await press('Next');
  expect(square()?.dataset.square).toBe('skill');
  server.view = { ...seen, steps: [step('start'), ...seen.steps] } satisfies SquareView;
  await show();
  expect(square()?.dataset.square).toBe('skill');
});

it('starts with what is new once, keeps it in the deck, and says that it was seen', async () => {
  server.view = { ...seen, newsSince: NEWS[1]?.at ?? null } satisfies SquareView;
  await show();
  expect(square()?.dataset.square).toBe('news');
  expect(square()?.querySelectorAll('li')).toHaveLength(1);
  expect(server.changes).toEqual([{ kind: 'news', at: newest }]);
  server.view = seen;
  await show();
  expect(square()?.dataset.square).toBe('news');
});

it('closes, and comes back with the next news only', async () => {
  await show();
  await press('Close until there is something new');
  expect([square(), room()]).toEqual([null, '']);
  expect(server.changes satisfies unknown[]).toEqual([{ kind: 'hide' } satisfies SquareChange]);
  await act(() => root.unmount());
  root = createRoot(container);
  server.view = { ...seen, hidden: true } satisfies SquareView;
  await show();
  expect(square()).toBeNull();
  server.view = { ...seen, hidden: true, newsSince: null } satisfies SquareView;
  await act(() => root.unmount());
  root = createRoot(container);
  await show();
  expect(square()?.dataset.square).toBe('news');
});

it('lies over the bottom left with room under it, and stands at the end of a list that has none beside it', async () => {
  await show({ list: true });
  expect([container.querySelector('main [data-square]'), room()]).toEqual([null, '324px']);
  await act(async () => size(1280));
  expect(container.querySelector('main [data-square]')).not.toBeNull();
  expect(room()).toBe('');
  await show({ list: false });
  await act(async () => size(1440, 500));
  expect([square(), room()]).toEqual([null, '']);
  await act(() => root.unmount());
  root = createRoot(container);
  size(390);
  await show({ list: false });
  expect(square()).toBeNull();
  await show({ list: true });
  expect(container.querySelector('main [data-square]')).not.toBeNull();
});

it('is gone under Settings and reads again what was done there', async () => {
  await show({ settingsOpen: true });
  expect([square(), server.reads]).toEqual([null, 0]);
  await show({ settingsOpen: false });
  expect(server.reads).toBe(1);
  expect(square()).not.toBeNull();
});

it('leads to where a step is done', async () => {
  server.view = { ...seen, steps: [step('inference'), step('start')] } satisfies SquareView;
  await show();
  await press('New workspace');
  expect(onCreate).toHaveBeenCalledOnce();
  await press('Next');
  await press('Claude');
  expect(window.location.search).toBe('?page=my-inference&do=connect%3Aclaude-subscription');
});

it('shows no tip about keys without a keyboard, and none about messages to somebody who can’t send one', () => {
  const tips = (acts: boolean, keyboard: boolean) => deckOf({ ...seen, steps: [] }, [], { staff: false, acts, keyboard, mac: true }).map(({ id }) => id);
  expect(tips(false, false)).toEqual(['tip:ghost', 'tip:star']);
  expect(tips(true, true)).toEqual(['tip:search', 'tip:comment', 'tip:steer', 'tip:ghost', 'tip:board', 'tip:star']);
  expect(firstCard(deckOf(seen, [], { staff: false, acts: true, keyboard: true, mac: true }))).toBe('mcp');
  expect([named(['A']), named(['A', 'B', 'C']), named(['A', 'B', 'C', 'D'])]).toEqual(['A', 'A, B and C', 'A, B and 2 more']);
});

it('has the team’s own steps after the first two, which their person ticks, and its tips before GitSpace’s that are on', async () => {
  const by = { principalId: 'p-theo', name: 'Theo' }, whom = { kind: 'everybody' as const };
  const view = { ...seen, steps: [step('answer', true), step('mcp', true)], own: [{ entry: { id: 'own-style', kind: 'step' as const, title: 'Read our style guide', text: '', link: 'https://riverbend.example/style', for: whom, by }, done: false }],
    tips: [{ id: 'own-photos', kind: 'tip' as const, title: 'Ask Ines about the photos', text: '', link: null, for: whom, by }], tipsOff: ['ghost'] } satisfies SquareView;
  expect(deckOf(view, [], { staff: false, acts: false, keyboard: false, mac: true }).map(({ id }) => id)).toEqual(['answer', 'own:own-style', 'mcp', 'tip:own-photos', 'tip:star']);
  server.view = view;
  await show();
  expect([square()?.dataset.square, square()?.textContent?.includes('Theo asks you to do this.')]).toEqual(['own:own-style', true]);
  await press('I’ve done it');
  expect(server.changes).toEqual([{ kind: 'tick', id: 'own-style', done: true }]);
});
