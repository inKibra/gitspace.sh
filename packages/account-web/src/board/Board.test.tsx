// @vitest-environment happy-dom
import { cloudWorkspaceDefinitionSchema } from '@gitspace/protocol/project-authority';
import type { WorkspacePeek } from '@gitspace/protocol/rpc-contract';
import type { WorkspacePhase, WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import { SidebarProvider } from '@gitspace/ui';
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { AppSidebar, type AppSidebarProps, type SidebarProject, type SidebarWorkspace } from '../AppSidebar.js';
import { navigateProductUrl, productRouteFromLocation } from '../routes.js';
import type { GraphRelations } from '../sidebar/project-graph.js';
import { peekSource } from './LivePeekDetails.js';
import { PeekDetailsContext, type PeekSource } from './WorkPeek.js';

// The Inbox has its own tests (inbox/). The factory runs before the file's static imports, so it loads React itself.
vi.mock('../inbox/index.js', async () => {
  const { createContext } = await import('react');
  return {
    InboxSourcesContext: createContext({}), InboxButton: () => null, InboxPage: () => null, readOpenLine: () => null, useWaitingSummary: () => null,
  };
});

const NOW = '2026-12-27T21:30:00.000Z';
const STARTED = new Date();
let root: Root;
let container: HTMLDivElement;
let panelWidth = 304;
let shownProjects: readonly SidebarProject[] = [];
let onSetPhase: Mock<NonNullable<AppSidebarProps['onSetPhase']>>;
let onSetPinned: Mock<NonNullable<AppSidebarProps['onSetPinned']>>;
let onSelectWorkspace: Mock<AppSidebarProps['onSelectWorkspace']>;
let peeks: PeekSource | null = null;

function status(color: WorkspaceStatusColor) {
  return { primaryColor: color, agents: { green: color === 'green' ? 1 : 0, blue: 0, orange: color === 'orange' ? 1 : 0, red: color === 'red' ? 1 : 0 }, machines: { attached: 1, online: 1, ready: 1 }, sync: { conflicts: 0, problems: 0 } };
}

interface Spec { id: string; phase: WorkspacePhase; color: WorkspaceStatusColor; pinned?: boolean; stackedOn?: string; dependsOn?: readonly string[]; stateSince?: string; waitingSince?: string; runs?: string }

function project(id: string, name: string, specs: readonly Spec[]): SidebarProject {
  const workspaces: SidebarWorkspace[] = specs.map((spec) => ({ id: spec.id, projectId: id, name: spec.id, branch: `feature/${spec.id}`, closedAt: null, phase: spec.phase, ...(spec.pinned ? { definition: cloudWorkspaceDefinitionSchema.parse({ id: spec.id, projectId: id, kind: 'worktree', name: spec.id, branch: `feature/${spec.id}`, phase: spec.phase, sourceKind: 'base', sourceRef: 'main', lifecycle: 'active', goalId: null, revision: 1, archivedAt: null, createdAt: NOW, updatedAt: NOW, pinned: true }) } : {}),
    summary: { holder: { kind: 'cloud' }, closedAt: null, freshness: 'fresh', status: { ...status(spec.color), ...(spec.runs ? { runs: { kind: 'command', name: spec.runs, since: null, more: 0 } } : {}) }, preview: `${spec.id} is at work`,
      stateSince: spec.stateSince ? new Date(spec.stateSince) : STARTED, waitingSince: spec.waitingSince ? new Date(spec.waitingSince) : null } }));
  const relations = Object.fromEntries(specs.map((spec): [string, GraphRelations] => [spec.id, { dependsOn: spec.dependsOn ?? [], relatedTo: [], stackedOn: spec.stackedOn ?? null, position: null, aheadOfParent: null }]));
  return { id, name, lifecycle: 'active', workspaces, graph: { baseBranch: 'main', relations, pullRequests: {} } };
}

const PROJECTS: readonly SidebarProject[] = [
  project('crumb', 'Crumb', [
    { id: 'slot-holds', phase: 'code', color: 'orange' },
    { id: 'slot-picker-ui', phase: 'code', color: 'green', stackedOn: 'slot-holds' },
    { id: 'loyalty-stamps', phase: 'plan', color: 'orange' },
    { id: 'menu-cache', phase: 'review', color: 'blue' },
    { id: 'allergen-labels', phase: 'review', color: 'dim', dependsOn: ['menu-cache'] },
    { id: 'checkout', phase: 'ship', color: 'red' },
  ]),
  project('ledger', 'Ledger', [
    { id: 'invoice-pdf', phase: 'code', color: 'green', runs: 'bun run render' },
    { id: 'bank-feed', phase: 'code', color: 'orange' },
  ]),
];

/** The account frame's part the board needs: the sidebar, its route and the workspace open, from the URL. */
function Frame() {
  const [href, setHref] = useState(window.location.href);
  useEffect(() => {
    const changed = (): void => setHref(window.location.href);
    window.addEventListener('popstate', changed);
    return () => window.removeEventListener('popstate', changed);
  }, []);
  const url = new URL(href);
  const route = productRouteFromLocation(url);
  const projectId = url.searchParams.get('project');
  return <PeekDetailsContext.Provider value={peeks}><SidebarProvider persist={false} width="19rem">
    <AppSidebar view={route === 'settings' ? 'agent' : route} onView={() => undefined} selected={projectId ? { projectId, workspaceId: url.searchParams.get('workspace') } : null}
      projects={shownProjects} machines={[]} onSelectWorkspace={onSelectWorkspace} onSetPhase={onSetPhase} onSetPinned={onSetPinned} />
  </SidebarProvider></PeekDetailsContext.Provider>;
}

async function show(path: string): Promise<void> {
  window.history.replaceState(null, '', path);
  await act(() => root.render(<Frame />));
  await act(() => navigateProductUrl(new URL(path, window.location.origin), 'replace'));
}

function location(): URL {
  return new URL(window.location.href);
}

function column(key: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(`[data-column="${key}"]`);
  if (!found) throw new Error(`No column ${key}`);
  return found;
}

function cards(key: string): string[] {
  return [...column(key).querySelectorAll<HTMLElement>('[data-card]')].map((card) => card.dataset.card ?? '');
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.getAttribute('aria-label') === label || candidate.textContent === label);
  if (!found) throw new Error(`No button ${label}`);
  return found;
}

async function drag(target: Element, from: number, to: number): Promise<void> {
  await act(() => { target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: from, clientY: 10, button: 0, pointerId: 1 })); });
  await act(() => { target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: to, clientY: 10, pointerId: 1 })); });
}

async function release(target: Element, at: number): Promise<void> {
  await act(() => { target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: at, clientY: 10, pointerId: 1 })); });
}

async function key(name: string): Promise<void> {
  await act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })); });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', 1440);
  if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get(this: HTMLElement) { return this.dataset.slot === 'sidebar' ? panelWidth : 0; } });
  panelWidth = 304;
  shownProjects = PROJECTS;
  onSetPhase = vi.fn(async () => undefined);
  onSetPinned = vi.fn(async () => undefined);
  onSelectWorkspace = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth');
  Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
  vi.unstubAllGlobals();
});

it('opens the board from the rail, and toggles it with B', async () => {
  await show('/');
  const rail = container.querySelector<HTMLButtonElement>('[data-rail="board"]');
  expect(rail?.getAttribute('aria-label')).toBe('Board');
  await act(() => rail?.click());
  expect(location().pathname).toBe('/board');
  expect(container.querySelector('[data-rail="board"]')?.getAttribute('aria-current')).toBe('page');
  await key('b');
  expect(location().pathname).toBe('/');
  await key('B');
  expect(location().pathname).toBe('/board');
  // B typed into a field is text, not the board.
  const field = document.createElement('input');
  container.append(field);
  await act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true })); });
  expect(location().pathname).toBe('/board');
});

/** Drags a card to where `under` says it is dropped: a column, or `pinned`. */
async function dragCard(id: string, under: string): Promise<void> {
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [column(under)] });
  const card = container.querySelector(`[data-card="${id}"]`);
  if (!card) throw new Error(`No card ${id}`);
  await act(() => { card.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10, button: 0 })); });
  await act(() => { window.dispatchEvent(new PointerEvent('pointermove', { clientX: 300, clientY: 40 })); });
  await act(async () => { window.dispatchEvent(new PointerEvent('pointerup', { clientX: 300, clientY: 40 })); });
  Reflect.deleteProperty(document, 'elementsFromPoint');
}

it('keeps the width the list is dragged to, and becomes the board where no workspace fits beside it', async () => {
  await show('/?project=ledger&workspace=bank-feed');
  const edge = container.querySelector<HTMLElement>('[data-sidebar-edge]'), width = () => container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')?.style.getPropertyValue('--sidebar-width');
  if (!edge) throw new Error('No edge');
  await drag(edge, 304, 800);
  await release(edge, 800);
  expect([location().pathname, width()]).toEqual(['/', '800px']);
  panelWidth = 800;
  await drag(edge, 800, 1100);
  await release(edge, 1100);
  expect([location().pathname, width()]).toEqual(['/board', '100%']);
});

it('is always by phase: every phase stands there, an empty one too, with who needs you first', async () => {
  await show('/board');
  expect([...container.querySelectorAll<HTMLElement>('section[data-column]')].map(({ dataset }) => dataset.column)).toEqual(['plan', 'code', 'review', 'ship']);
  expect(cards('code')).toEqual(['bank-feed', 'slot-holds', 'invoice-pdf']);
  expect(column('code').textContent).toMatch(/Work2 need you, 2 running/u);
  // A card says its agent's last words, or the command it left running.
  expect(['slot-holds', 'invoice-pdf'].map((id) => container.querySelector(`[data-card="${id}"] [data-workspace-preview]`)?.textContent)).toEqual(['slot-holds is at work', 'Runs: bun run render']);
  await show('/board?projects=ledger');
  expect(['plan', 'code', 'review', 'ship'].map((phase) => cards(phase).length)).toEqual([0, 2, 0, 0]);
});

it('filters by what the work is doing, the counts of the projects shown, and remembers it here', async () => {
  await show('/board');
  const running = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Filter workspaces"] button')].find((candidate) => candidate.textContent?.startsWith('Running'));
  expect(running()?.textContent).toBe('Running2');
  await act(() => running()?.click());
  // The stack stays whole, its head faded; the running member is in its pile.
  expect(cards('code')).toEqual(['invoice-pdf', 'slot-holds']);
  expect(container.querySelector('[data-card="slot-holds"]')?.className).toContain('opacity-40');
  await act(() => root.unmount());
  root = createRoot(container);
  await show('/');
  expect(running()?.getAttribute('aria-pressed')).toBe('true');
  expect(cards('code')).toEqual(['invoice-pdf', 'slot-holds', 'slot-picker-ui']);
});

it('keeps a stack together in its head\'s column: a pile that unfolds into cards, remembered here, with whoever needs somebody always out', async () => {
  shownProjects = [project('ovens', 'Ovens', [
    { id: 'oven-core', phase: 'review', color: 'blue' }, { id: 'oven-api', phase: 'code', color: 'green', stackedOn: 'oven-core' }, { id: 'oven-docs', phase: 'code', color: 'orange', stackedOn: 'oven-core' }, { id: 'oven-ui', phase: 'plan', color: 'blue', stackedOn: 'oven-api' },
  ])];
  await show('/board');
  const chips = () => [...container.querySelectorAll<HTMLElement>('[data-pile-chip]')].map((chip) => chip.dataset.pileChip);
  // Its own phase is Work, and Work counts it, but it stands with its stack and says so.
  expect(cards('review')).toEqual(['oven-core', 'oven-docs']);
  expect(container.querySelector('[data-card="oven-docs"]')?.textContent).toContain('In Work');
  expect([cards('code'), column('code').textContent]).toEqual([[], 'Work1 needs you, 1 running']);
  expect(chips()).toEqual(['oven-ui', 'oven-api']);
  await act(() => button('Expand oven-core\'s stack').click());
  expect([cards('review'), chips()]).toEqual([['oven-core', 'oven-api', 'oven-ui', 'oven-docs'], []]);
  await act(() => root.unmount());
  root = createRoot(container);
  await show('/board');
  expect(cards('review')).toHaveLength(4);
  await act(() => button('Collapse oven-core\'s stack').click());
  expect(cards('review')).toEqual(['oven-core', 'oven-docs']);
  await act(() => container.querySelector<HTMLElement>('[data-pile-chip="oven-api"]')?.click());
  expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'oven-api' }));
  // Dropped where it stands, a member keeps its phase.
  await dragCard('oven-docs', 'review');
  expect(onSetPhase).not.toHaveBeenCalled();
});

it('takes the stack along with a pinned head', async () => {
  shownProjects = [project('ovens', 'Ovens', [{ id: 'oven-watch', phase: 'code', color: 'blue', pinned: true }, { id: 'oven-alarm', phase: 'code', color: 'orange', stackedOn: 'oven-watch' }, { id: 'oven-log', phase: 'code', color: 'green', stackedOn: 'oven-watch' }])];
  await show('/board');
  expect(cards('pinned')).toEqual(['ovens', 'oven-watch', 'oven-alarm']);
  expect(container.querySelector('[data-pile-chip="oven-log"]')).not.toBeNull();
  expect([cards('code'), column('code').textContent]).toEqual([[], 'Work']);
});

it('pins a card dropped beside the project agent, and a pinned one dropped on a phase goes back there; both with Undo', async () => {
  shownProjects = [...PROJECTS, project('ovens', 'Ovens', [{ id: 'oven-watch', phase: 'code', color: 'blue', pinned: true, stateSince: '2026-01-01T00:00:00.000Z' }])];
  await show('/board');
  // Pinned work is in no phase, and not quiet however old.
  expect(cards('pinned')).toContain('oven-watch');
  expect(['plan', 'code', 'review', 'ship'].flatMap(cards)).not.toContain('oven-watch');
  await dragCard('menu-cache', 'pinned');
  expect(onSetPinned).toHaveBeenLastCalledWith('menu-cache', true);
  await act(async () => button('Undo').click());
  expect(onSetPinned).toHaveBeenLastCalledWith('menu-cache', false);
  await dragCard('oven-watch', 'review');
  expect(onSetPinned).toHaveBeenLastCalledWith('oven-watch', false);
  expect(onSetPhase).toHaveBeenLastCalledWith('ovens', 'oven-watch', 'review', 'code');
  await act(async () => button('Undo').click());
  expect(onSetPhase).toHaveBeenLastCalledWith('ovens', 'oven-watch', 'code', 'review');
  expect(onSetPinned).toHaveBeenLastCalledWith('oven-watch', true);
});

it('moves a card dragged to another Phase column, with Undo, and refuses a move the phase rule forbids', async () => {
  await show('/board');
  await act(() => button('Expand slot-holds\'s stack').click());
  await dragCard('slot-picker-ui', 'review');
  expect(onSetPhase).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Stacked on slot-holds');

  await dragCard('loyalty-stamps', 'code');
  expect(onSetPhase).toHaveBeenCalledWith('crumb', 'loyalty-stamps', 'code', 'plan');
  await act(async () => button('Undo').click());
  expect(onSetPhase).toHaveBeenLastCalledWith('crumb', 'loyalty-stamps', 'plan', 'code');
});

it('has the whole page, and a card opens its workspace', async () => {
  await show('/board');
  expect(container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')?.style.getPropertyValue('--sidebar-width')).toBe('100%');
  await act(() => container.querySelector<HTMLElement>('[data-card="bank-feed"]')?.click());
  expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'bank-feed', projectId: 'ledger' }));
});

it('returns from the whole board to the list with the last workspace opened, or the board’s first', async () => {
  await show('/board');
  expect(button('Sidebar view')).toBeDefined();
  await act(() => button('Sidebar view').click());
  expect(location().pathname).toBe('/');
  expect(location().searchParams.get('workspace')).toBe('bank-feed');

  await show('/?project=crumb&workspace=menu-cache');
  await key('b');
  await act(() => button('Sidebar view').click());
  expect(location().searchParams.get('project')).toBe('crumb');
  expect(location().searchParams.get('workspace')).toBe('menu-cache');
});

/** A phone's width, as the page and its media queries read it. */
function onPhone(): void {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: /max-width: 767px/u.test(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
}
const sheet = () => document.querySelector('[role="dialog"]');

it('is the page itself on a phone, with the workspaces and the way to every other page on it', async () => {
  onPhone();
  await show('/board');
  expect(sheet()).toBeNull();
  const board = container.querySelector<HTMLElement>('[data-slot="sidebar"]');
  // The kit's own sidebar is hidden under this width; the board isn't in it.
  expect(board?.className).not.toMatch(/max-md:hidden|(^| )hidden/u);
  expect(cards('code')).toContain('slot-holds');
  // Under each other the furthest phase is on top.
  expect([...container.querySelectorAll<HTMLElement>('section[data-column]')].map(({ dataset }) => dataset.column)).toEqual(['ship', 'review', 'code', 'plan']);
  expect(board?.querySelector('nav[aria-label="Navigate"]')).not.toBeNull();
  expect(container.querySelector('button[aria-label="Sidebar view"]')).toBeNull();
});

it('closes the phone’s sheet for whatever is picked in it', async () => {
  onPhone();
  await show('/machines');
  const open = async () => { await key('['); await vi.waitFor(() => expect(sheet()).not.toBeNull()); };
  await open();
  await act(async () => sheet()?.querySelector<HTMLElement>('[data-rail="board"]')?.click());
  await vi.waitFor(() => expect(sheet()).toBeNull());
  expect(location().pathname).toBe('/board');
  await show('/machines');
  await open();
  await act(async () => sheet()?.querySelector<HTMLElement>('button[aria-label="People"]')?.click());
  await vi.waitFor(() => expect(sheet()).toBeNull());
});

it('says more beside a card the pointer rests on, reads it once, and opens with what is known when that fails', async () => {
  const details: WorkspacePeek = { message: { text: 'The slots hold for ten minutes.', at: NOW }, question: null, requirements: [{ title: 'Two people can’t take one slot', state: 'review' }], files: [], computer: 'Darktop' };
  const read = vi.fn(async (_projectId: string, workspaceId: string, _files: boolean) => { if (workspaceId === 'checkout') throw new Error('No answer'); return workspaceId === 'bank-feed' ? { ...details, message: null } : details; });
  peeks = peekSource(read);
  vi.useFakeTimers();
  try {
    await show('/board');
    const card = (id: string) => column(id === 'checkout' ? 'ship' : 'code').querySelector(`[data-card="${id}"]`);
    const rest = async (id: string, ms: number) => act(async () => { card(id)?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 5, pointerType: 'mouse' })); await vi.advanceTimersByTimeAsync(ms); });
    const panel = () => document.querySelector('[data-peek]');
    await rest('slot-holds', 100);
    await rest('bank-feed', 100);
    expect(read).not.toHaveBeenCalled();
    await rest('slot-holds', 500);
    for (const words of ['The slots hold for ten minutes.', 'Two people can’t take one slot', 'on Darktop', 'Its stack']) expect(panel()?.textContent).toContain(words);
    await key('Escape');
    expect(panel()).toBeNull();
    await rest('checkout', 500);
    expect(panel()?.textContent).toContain('checkout is at work');
    await key('Escape');
    await rest('bank-feed', 500);
    expect(panel()?.textContent).toContain('bank-feed is at work');
    await key('Escape');
    await rest('slot-holds', 500);
    expect(panel()?.textContent).toContain('The slots hold for ten minutes.');
    expect(read.mock.calls.filter(([, id]) => id === 'slot-holds')).toEqual([['crumb', 'slot-holds', false]]);
  } finally {
    vi.useRealTimers();
    peeks = null;
  }
});
