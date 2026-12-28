// @vitest-environment happy-dom
import type { WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CommentLayer, type CommentLayerValue } from '../comments/context.js';
import { InboxSourcesContext } from './data.js';
import { InboxPage } from './InboxPage.js';
import { LineReview } from './LineReview.js';
import { readOpenLine } from './location.js';
import type { InboxSources } from './model.js';
import { StackToasts } from '../sidebar/stack-toast.js';

const overview = vi.hoisted(() => ({ changeGuide: null as { sections: unknown[] } | null }));
const github = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ status: 'ok', value: { line: '#7 is approved on GitHub too.' } })));
vi.mock('result-rpc/react', async (original) => ({ ...await original<object>(), useResultQuery: () => ({ state: 'success', value: overview }) }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { inspector: {}, workspace: { review: { github } } }, stepUpRpcClient: () => ({}) }));
// What opens under a line is its workspace's own page.
vi.mock('./LineContent.js', () => ({ LineContent: ({ line }: { line: { key: string } }) => <p>The page of {line.key}</p> }));

const NOW = Date.parse('2026-11-23T12:00:00.000Z'), STAMP = '2026-11-01T00:00:00.000Z';
const NAMES: Record<string, string> = { crumb: 'Storefront', oven: 'Oven Ops' };
/** A workspace whose agent asks, since that many minutes. */
function asks(projectId: string, workspaceId: string, minutes: number): WorkspaceStatusRow {
  const since = new Date(NOW - minutes * 60_000).toISOString();
  return { projectId, workspaceId, status: { ...emptyWorkspaceStatus, primaryColor: 'orange' }, preview: null, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since, holders: ['p-maya'],
    waiting: { more: 0, items: [{ kind: 'ask', key: `q:${workspaceId}`, since, title: `What of ${workspaceId}?`, characters: 12, conversation: { id: 'main', agent: null }, choices: [] }] } };
}
function sources(rows: WorkspaceStatusRow[]): InboxSources {
  return {
    rows, viewer: 'p-maya', managesStorage: false, incidents: [], topics: new Map(), dismissedMachines: new Set(), sponsors: new Map(), waits: [], reviews: [], needsYou: { items: [], notices: [], settings: [], unread: [] },
    directory: {
      projects: Object.entries(NAMES).map(([id, name]) => ({ id, name, lifecycle: 'active', repositoryReference: null, baseBranch: 'main', role: null, source: null, revision: 1, remote: null, archivedAt: null, updatedAt: STAMP })),
      workspaces: ['prices', 'reminder', 'route'].map((id) => ({ id, projectId: id === 'route' ? 'oven' : 'crumb', kind: 'worktree', name: id, branch: id, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', generation: 1, revision: 1, archivedAt: null, createdAt: STAMP, updatedAt: STAMP, remote: null, repositories: [], relations: { dependsOn: [], relatedTo: [], stackedOn: null } })),
      placements: [], machines: [],
    },
  } as unknown as InboxSources;
}

let root: Root, container: HTMLDivElement;
const projects = Object.entries(NAMES).map(([id, name]) => ({ id, name }));
beforeEach(() => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.localStorage.clear();
  window.history.replaceState({}, '', '/inbox');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

const show = (value: InboxSources) => act(async () => root.render(<StackToasts><InboxSourcesContext.Provider value={value}>
  <InboxPage open={readOpenLine()} projects={projects} mayArchive={() => true} onArchive={() => {}} />
</InboxSourcesContext.Provider></StackToasts>));
const lines = () => [...container.querySelectorAll<HTMLElement>('[data-line]')].map((line) => line.dataset['line']);
const click = (element: Element | null | undefined) => act(async () => { (element as HTMLElement).click(); });
const button = (label: string | RegExp) => [...document.body.querySelectorAll<HTMLElement>('button, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]')].find(({ textContent }) => typeof label === 'string' ? textContent?.trim() === label : label.test(textContent ?? ''));

it('opens a line in place; answered, it stays as done until another is opened, and a new one doesn’t move the others', async () => {
  await show(sources([asks('crumb', 'prices', 5), asks('crumb', 'reminder', 9)]));
  expect(lines()).toEqual(['prices', 'reminder']);
  await click(container.querySelector('[data-line="prices"] button'));
  expect(readOpenLine()).toBe('prices');
  // It is answered, and the newest question of all comes in.
  const later = sources([{ ...asks('crumb', 'prices', 5), waiting: { items: [], more: 0 }, status: { ...emptyWorkspaceStatus, primaryColor: 'green' } }, asks('crumb', 'reminder', 9), asks('oven', 'route', 0)]);
  await show(later);
  expect(lines()).toEqual(['prices', 'reminder', 'route']);
  expect(container.querySelector('[data-line="prices"]')?.textContent).toContain('Done');
  expect(container.textContent).toContain('The page of prices');
  expect(button(/^Needs you/u)?.textContent).toBe('Needs you2');
  await click(container.querySelector('[data-line="reminder"] button'));
  await show(later);
  expect(lines()).toEqual(['reminder', 'route']);
});

it('narrows to a project, and remembers it in this browser', async () => {
  const value = sources([asks('crumb', 'prices', 5), asks('oven', 'route', 9)]);
  await show(value);
  expect(container.querySelector('[data-line="route"]')?.textContent).toContain('route · Oven Ops');
  await click(button('All projects'));
  await click(document.body.querySelector('[role="menuitemradio"][aria-label="Oven Ops · 1"]'));
  expect(lines()).toEqual(['route']);
  act(() => root.unmount());
  root = createRoot(container);
  await show(value);
  expect(lines()).toEqual(['route']);
  expect(container.querySelector('header')?.textContent).toContain('Oven Ops');
});

it('says so when nothing waits', async () => {
  await show(sources([]));
  expect(container.textContent).toContain('Nothing waits for you');
});

it('sends what the holder says of a review to their agent with the second click, and changes only with words', async () => {
  const onSay = vi.fn(async () => {});
  const review = (guided: boolean) => { overview.changeGuide = guided ? { sections: [{}] } : null; return act(async () => root.render(<LineReview spaceId="prices" generation={1} pull={{ number: 7, title: 'Prices', url: null, state: 'open', checks: 'passing' }} onSay={onSay} guide={() => <p>The guide</p>} message={<p>The last message</p>} changes={() => <p>The files</p>} />)); };
  await review(true);
  expect(container.textContent).toContain('The guide');
  expect(container.textContent).not.toContain('The last message');
  await click(button('Merge…'));
  expect(onSay).not.toHaveBeenCalled();
  await click(button('Merge'));
  expect(onSay).toHaveBeenCalledExactlyOnceWith('LGTM. Merge #7.', []);
  // Their approval is on GitHub before the agent merges.
  expect(github).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', version: null, decision: 'lgtm', note: null });
  expect(github.mock.invocationCallOrder[0]).toBeLessThan(onSay.mock.invocationCallOrder[0] ?? 0);
  expect(container.textContent).toContain('Your agent merges it, or says why not. #7 is approved on GitHub too.');
  await click(button('Needs changes…'));
  expect(button('Send')?.hasAttribute('disabled')).toBe(true);
  // Without a guide the agent's last message says what was done.
  await review(false);
  expect(container.textContent).toContain('The last message');
});

it('sends the comments they made on the review with it, which are words enough', async () => {
  const onSay = vi.fn(async () => {}), note = (id: string, text: string, state: 'staged' | 'sent') => ({ id, note: text, state, anchor: {}, replies: [] });
  const layer = { notes: [note('c1', 'Bigger numbers', 'staged'), note('c2', 'Said before', 'sent')] } as unknown as CommentLayerValue;
  await act(async () => root.render(<CommentLayer.Provider value={layer}><LineReview spaceId="prices" generation={1} pull={{ number: 7, title: 'Prices', url: null, state: 'open', checks: 'passing' }} onSay={onSay} guide={() => null} message={null} changes={() => null} /></CommentLayer.Provider>));
  await click(button('Needs changes…'));
  expect(container.textContent).toContain('Your comment goes with it.');
  await click(button('Send'));
  expect(onSay).toHaveBeenCalledExactlyOnceWith('This needs changes.', [{ id: 'c1', note: 'Bigger numbers' }]);
  // On GitHub a comment would stand without what it is about.
  expect(github).toHaveBeenLastCalledWith({ workspaceId: 'prices', version: null, decision: 'changes', note: 'My comments are in GitSpace.' });
});
