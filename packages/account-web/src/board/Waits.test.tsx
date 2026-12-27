// @vitest-environment happy-dom
import { DEFAULT_PROJECT_ROLES, type ProjectRole } from '@gitspace/protocol/teams';
import type { WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import { emptyWorkspaceStatus, type StackRestack, type WaitingItem, type WorkspacePhase, type WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import { SidebarProvider } from '@gitspace/ui';
import { act, useContext, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { AppSidebar, type AppSidebarProps, type SidebarProject } from '../AppSidebar.js';
import { InboxSourcesContext } from '../inbox/index.js';
import { ProjectPermissionContext } from '../project-permission.js';
import type { InboxSources } from '../inbox/model.js';
import { navigateProductUrl, productRouteFromLocation } from '../routes.js';
import { ProjectGraphsContext, type LinkedPullRequest, type ProjectGraph } from '../sidebar/project-graph.js';
import { closeBeside } from './location.js';
import { PhoneBoardBar } from './WaitsBar.js';
import { WaitsProvider } from './WaitsProvider.js';
import { TookMessageContext } from './waits-context.js';
import { laterChoices } from './waits.js';

const { put, putOff } = vi.hoisted(() => ({ put: vi.fn(), putOff: vi.fn() }));
vi.mock('../rpc-client.js', async (original) => ({ ...await original<object>(), rpcClient: { secrets: { put }, needsYou: { putOff } } }));

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const DAY = 24 * 60;
const ME = 'maya';

type Spec = {
  id: string; project?: string; phase?: WorkspacePhase; color?: WorkspaceStatusColor; holders?: string[]; said?: string | null; since?: number;
  waiting?: WaitingItem[]; pulls?: LinkedPullRequest[]; goal?: { met: number; total: number }; dependsOn?: string[];
};

function ask(key: string, title: string, minutes: number): Extract<WaitingItem, { kind: 'ask' }> {
  return { kind: 'ask', key, since: ago(minutes), title, characters: title.length, conversation: { id: '1', agent: null }, choices: [] };
}
function pull(number: number, state: 'open' | 'merged', checks: LinkedPullRequest['checks'] = null): LinkedPullRequest {
  return { number, title: `Change ${number}`, url: null, state, checks };
}

/** An account as the page holds it: the Inbox's sources, the sidebar's projects and what is read of each project. */
type Account = { sources: InboxSources; graphs: Readonly<Record<string, ProjectGraph>>; projects: readonly SidebarProject[] };

function account(specs: readonly Spec[], role: ProjectRole = DEFAULT_PROJECT_ROLES.lead): Account {
  const stamp = '2026-11-01T00:00:00.000Z';
  const ids = [...new Set(['storefront', ...specs.map((spec) => spec.project ?? 'storefront')])];
  const names: Record<string, string> = { storefront: 'Storefront', ovens: 'Oven Ops' };
  const rows = specs.map((spec): WorkspaceStatusRow => ({
    projectId: spec.project ?? 'storefront', workspaceId: spec.id, status: { ...emptyWorkspaceStatus, primaryColor: spec.color ?? (spec.waiting ? 'orange' : 'blue') },
    preview: spec.said === undefined ? `${spec.id} is done` : spec.said, waiting: { items: spec.waiting ?? [], more: 0 }, goal: spec.goal ? { title: spec.id, emoji: null, ready: 0, step: null, ...spec.goal } : null, work: null, picture: null, pulls: [], since: ago(spec.since ?? 30), ...spec.holders ? { holders: spec.holders } : {},
  }));
  const places = specs.filter((spec) => spec.id !== (spec.project ?? 'storefront'));
  const sources: InboxSources = {
    rows, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer: ME, managesStorage: false, sponsors: new Map(), needsYou: { items: [], notices: [], settings: [], unread: [] }, waits: { requests: [], later: [] }, reviews: [],
    directory: {
      projects: ids.map((id) => ({ id, name: names[id] ?? id, lifecycle: 'active', repositoryReference: null, baseBranch: 'main', role: null, source: null, revision: 1, remote: null, archivedAt: null, updatedAt: stamp, viewerRole: { id: role.id, name: role.name, allowed: [...role.allowed] } })),
      workspaces: places.map((spec) => ({ id: spec.id, projectId: spec.project ?? 'storefront', name: spec.id, branch: spec.id, phase: spec.phase ?? 'code', kind: 'worktree', sourceKind: 'base', sourceRef: '', sourceCommit: null, lifecycle: 'active', goalId: null, revision: 1, remote: null, archivedAt: null, createdAt: stamp, updatedAt: stamp, cloudRuntime: true, relations: { dependsOn: spec.dependsOn ?? [], relatedTo: [], stackedOn: null } })),
      placements: [], machines: [],
    },
  };
  const graphs: Record<string, ProjectGraph> = Object.fromEntries(ids.map((id) => [id, { baseBranch: 'main', relations: {}, pullRequests: Object.fromEntries(places.filter((spec) => (spec.project ?? 'storefront') === id).map((spec) => [spec.id, spec.pulls ?? []])) }]));
  const projects: SidebarProject[] = ids.map((id) => ({ id, name: names[id] ?? id, lifecycle: 'active', graph: graphs[id], workspaces: places.filter((spec) => (spec.project ?? 'storefront') === id).map((spec) => ({ id: spec.id, projectId: id, name: spec.id, branch: spec.id, closedAt: null, phase: spec.phase ?? 'code', summary: undefined })) }));
  return { sources, graphs, projects };
}

let root: Root;
let container: HTMLDivElement;
let shown: Account;
let tookMessage: (key: string) => void;
let onArchive: Mock<NonNullable<AppSidebarProps['onArchive']>>;

/** The part of the workspace the board hears from: what it was sent. */
function Workspace() {
  tookMessage = useContext(TookMessageContext);
  return <textarea aria-label="Message" />;
}

function Frame() {
  const [href, setHref] = useState(window.location.href);
  useEffect(() => {
    const changed = (): void => setHref(window.location.href);
    window.addEventListener('popstate', changed);
    return () => window.removeEventListener('popstate', changed);
  }, []);
  const url = new URL(href), route = productRouteFromLocation(url), projectId = url.searchParams.get('project');
  return <InboxSourcesContext.Provider value={shown.sources}><ProjectGraphsContext.Provider value={shown.graphs}><ProjectPermissionContext.Provider value={(id, action) => shown.sources.directory?.projects.find((project) => project.id === id)?.viewerRole?.allowed.includes(action) ?? true}>
    <WaitsProvider location={url} onBoard={route === 'board'}><SidebarProvider persist={false} width="19rem">
      <AppSidebar view={route === 'settings' ? 'agent' : route} onView={() => undefined} selected={projectId ? { projectId, workspaceId: url.searchParams.get('workspace') } : null}
        projects={shown.projects} machines={[]} onSelectWorkspace={() => undefined} onArchive={onArchive} />
      {projectId ? <><PhoneBoardBar /><Workspace /></> : null}
    </SidebarProvider></WaitsProvider>
  </ProjectPermissionContext.Provider></ProjectGraphsContext.Provider></InboxSourcesContext.Provider>;
}

async function show(path: string, next: Account): Promise<void> {
  shown = next;
  window.history.replaceState(null, '', path);
  await act(() => root.render(<Frame />));
}
/** The account changes, as a status report brings it. */
async function change(next: Account): Promise<void> {
  shown = next;
  await act(() => root.render(<Frame />));
}
async function pass(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
function rows(group?: string): string[] {
  const place = group === undefined ? container : container.querySelector(`[data-waits] section[aria-label="${group}"]`);
  return [...place?.querySelectorAll<HTMLElement>('[data-waits-row]') ?? []].map((row) => row.dataset.waitsRow ?? '');
}
function row(id: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(`[data-waits-row="${id}"]`);
  if (!found) throw new Error(`No row ${id} in ${rows().join(', ')}`);
  return found;
}
function button(label: string | RegExp, within: ParentNode = document): HTMLButtonElement {
  const found = [...within.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => [candidate.getAttribute('aria-label'), candidate.textContent?.trim()].some((text) => typeof label === 'string' ? text === label : label.test(text ?? '')));
  if (!found) throw new Error(`No button ${String(label)}`);
  return found;
}
async function key(name: string, target: Element = document.body): Promise<void> {
  await act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })); });
}
const open = (): string | null => new URL(window.location.href).searchParams.get('workspace');

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', 1360);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  onArchive = vi.fn(async () => undefined);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const QUESTIONS: readonly Spec[] = [
  { id: 'delivery', waiting: [ask('q-late', 'What does a delivery cost?', 20)] },
  { id: 'opening', waiting: [ask('q-early', 'Which hours on Sunday?', 90)] },
  { id: 'prices', waiting: [ask('q-held-up', 'Merge both price lists?', 10)] },
  { id: 'labels', color: 'green', dependsOn: ['prices'] },
];

it('lists what waits for the viewer in groups, each with why, and leaves out what others hold or agents still do', async () => {
  await show('/board', account([
    ...QUESTIONS,
    { id: 'stale', waiting: [ask('q-stale', 'Still wanted?', 3 * DAY)] },
    { id: 'storefront', waiting: [ask('q-agent', 'Archive the old menus?', 5)] },
    { id: 'theirs', holders: ['theo'], waiting: [ask('q-theirs', 'For Theo?', 5)] },
    { id: 'theirs-done', holders: ['theo'] },
    { id: 'receipts', phase: 'review', pulls: [pull(12, 'open', 'failing')] },
    { id: 'menu', phase: 'review', said: '**Done.** Ready to look at.', holders: [ME] },
    { id: 'notes', phase: 'plan', said: 'Here is the plan.' },
    { id: 'shipped', phase: 'ship', pulls: [pull(9, 'merged')] },
    { id: 'forgotten', since: 20 * DAY },
  ]));
  // What another workspace waits on first, then the longest wait.
  expect(rows('Needs you')).toEqual(['prices', 'opening', 'delivery', 'storefront']);
  expect(row('prices').textContent).toContain('Merge both price lists?');
  expect(row('prices').textContent).toContain('1 waits on it');
  expect(row('storefront').textContent).toContain('Project agent');
  expect(rows('Waiting for more than two days')).toEqual(['stale']);
  expect(rows('Review').sort()).toEqual(['menu', 'receipts']);
  expect(row('receipts').textContent).toContain('A check fails on #12');
  expect(rows('Your turn')).toEqual(['notes']);
  expect(rows('Merged')).toEqual(['shipped']);
  expect(container.textContent).not.toContain('For Theo?');
  expect(rows()).not.toContain('theirs-done');
  // Old turns are folded away, counted.
  expect(rows()).not.toContain('forgotten');
  await act(() => button(/^Older than two weeks/u).click());
  expect(rows('Older than two weeks')).toEqual(['forgotten']);
});

const noKey = (minutes: number): WaitingItem => ({ kind: 'setup-failed', key: 'setup', since: ago(minutes), title: 'Required environment secret MAPS_KEY is missing', characters: 0, machineId: 'desk', phase: 'workspace/materialize', runId: null, lastLine: '' });

it('asks for a missing secret once, however many workspaces wait for it, and saves it where it is asked', async () => {
  const specs: Spec[] = [{ id: 'vans', waiting: [noKey(20)] }, { id: 'stops', waiting: [noKey(5), ask('q-stops', 'Which stop first?', 5)] }, { id: 'tills', waiting: [{ ...noKey(5), title: 'npm ci ended with 1' }] }];
  await show('/board', account(specs));
  // The workspace whose only wait is the secret has no row of its own; the count is what the list shows.
  expect(rows('Needs you').sort()).toEqual(['stops', 'tills']);
  expect(row('stops').textContent).not.toContain('more');
  const entry = container.querySelectorAll<HTMLElement>('[data-secret]');
  expect([entry.length, entry[0]?.textContent]).toEqual([1, expect.stringContaining('2 workspaces wait for it: vans, stops')]);
  expect(container.querySelector('section[aria-label="Needs you"]')?.textContent).toMatch(/^Needs you3/u);

  put.mockResolvedValue({ status: 'ok', value: {} });
  const field = entry[0]?.querySelector('input');
  if (!field) throw new Error('No field for the secret');
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, 'abc'); field.dispatchEvent(new Event('input', { bubbles: true })); });
  await act(async () => button('Save', entry[0]).click());
  expect(put).toHaveBeenCalledExactlyOnceWith({ projectId: 'storefront', name: 'MAPS_KEY', value: 'abc' });
  expect(entry[0]?.textContent).toContain('Saved. They go on now.');

  // Somebody who may not save one reads who can.
  await act(() => root.render(null));
  const { allowed } = DEFAULT_PROJECT_ROLES.lead;
  await show('/board', account([{ id: 'vans', holders: [ME], waiting: [noKey(20)] }], { ...DEFAULT_PROJECT_ROLES.lead, allowed: new Set([...allowed].filter((action) => action !== 'secrets.edit')) }));
  expect(container.querySelector('[data-secret]')?.textContent).toContain('A Lead of Storefront can add it.');
  expect(container.querySelector('[data-secret] input')).toBeNull();
});

it('opens a workspace at the card that waits, and a project’s own agent', async () => {
  await show('/board?project=storefront&workspace=labels', account([...QUESTIONS, { id: 'storefront', waiting: [ask('q-agent', 'Archive the old menus?', 5)] }]));
  await act(() => button('delivery').click());
  const url = new URL(window.location.href);
  expect([url.pathname, url.searchParams.get('workspace'), url.searchParams.get('question')]).toEqual(['/board', 'delivery', 'q-late']);
  expect(row('delivery').getAttribute('aria-current')).toBe('true');
  await act(() => button('Project agent').click());
  const agent = new URL(window.location.href);
  expect([agent.searchParams.get('project'), agent.searchParams.has('workspace'), agent.searchParams.get('question')]).toEqual(['storefront', false, 'q-agent']);
  expect(row('storefront').getAttribute('aria-current')).toBe('true');
});

it('opens the first row by itself on a computer, without a step back to an empty page, and not on a phone', async () => {
  const steps = window.history.length;
  await show('/board', account(QUESTIONS));
  expect(open()).toBeNull();
  await pass(500);
  expect(open()).toBe('prices');
  expect(window.history.length).toBe(steps);

  vi.stubGlobal('innerWidth', 390);
  await show('/board', account(QUESTIONS));
  await act(() => navigateProductUrl(new URL('/board', window.location.origin), 'replace'));
  await pass(2_000);
  expect(open()).toBeNull();
});

it('opens the next one once the message went and the workspace no longer waits; the last one says nothing is left', async () => {
  await show('/board?project=storefront&workspace=opening', account(QUESTIONS));
  await pass(3_500);
  await act(() => tookMessage('opening'));
  // The message went, and the workspace has not reported yet: nothing moves.
  await pass(3_000);
  expect(open()).toBe('opening');
  await change(account(QUESTIONS.map((spec) => spec.id === 'opening' ? { id: 'opening', color: 'green' } : spec)));
  expect(container.querySelector('[data-waits-bar]')?.textContent).toContain('Next: delivery');
  expect(rows('Needs you')).toEqual(['prices', 'opening', 'delivery']);
  await pass(2_100);
  expect(open()).toBe('delivery');
  expect(rows('Needs you')).toEqual(['prices', 'delivery']);

  await change(account([{ id: 'delivery', color: 'green' }]));
  expect(container.querySelector('[data-waits-bar]')?.textContent).toContain('Nothing else waits for you');
});

/** The question of `opening` is answered while its workspace is open, and the agent goes on. */
async function answerOpening(how: () => void): Promise<void> {
  await show('/board?project=storefront&workspace=opening', account(QUESTIONS));
  await pass(3_500);
  await act(how);
  await change(account(QUESTIONS.map((spec) => spec.id === 'opening' ? { id: 'opening', color: 'green' } : spec)));
}

it('stays where the person goes on working: a key in the workspace turns the next one into an offer', async () => {
  await answerOpening(() => tookMessage('opening'));
  const box = container.querySelector('textarea');
  if (!box) throw new Error('No message box');
  await key('A', box);
  await pass(10_000);
  expect(open()).toBe('opening');
  await act(() => button('Next: delivery').click());
  expect(open()).toBe('delivery');
});

it('only offers the next one when the question was answered somewhere else', async () => {
  await answerOpening(() => undefined);
  await pass(10_000);
  expect(open()).toBe('opening');
  expect(container.querySelector('[data-waits-bar]')?.textContent).toContain('Next: delivery');
});

it('Stay keeps the workspace whose message went', async () => {
  await answerOpening(() => tookMessage('opening'));
  await act(() => button('Stay').click());
  await pass(10_000);
  expect(open()).toBe('opening');
});

const theoAsks = (workspaceId: string, minutes: number) => ({ requestId: `r-${workspaceId}`, workspaceId, projectId: 'storefront', requester: { principalId: 'theo', name: 'Theo' }, note: 'I can finish it', createdAt: ago(minutes), expiresAt: ago(minutes - DAY) });
const needsNumber = (): string | undefined => /^Needs you(\d+)/u.exec(container.querySelector('section[aria-label="Needs you"]')?.textContent ?? '')?.[1];

it('lists who asks for a handle where the workspace waits, counted, until the request lapses', async () => {
  const next = account([{ id: 'delivery', holders: [ME], waiting: [ask('q', 'What does a delivery cost?', 20)] }, { id: 'prices', holders: [ME], color: 'green' }]);
  await show('/board', { ...next, sources: { ...next.sources, waits: { requests: [theoAsks('delivery', 10), theoAsks('prices', DAY - 2)], later: [] } } });
  expect(rows('Needs you').sort()).toEqual(['delivery', 'prices']);
  expect(row('prices').textContent).toContain('Theo asks for the handle: “I can finish it”');
  expect(row('delivery').textContent).toContain('and 1 more');
  expect(needsNumber()).toBe('3');
  await pass(3 * 60_000);
  // Its row stays only while its workspace is open.
  expect(row('prices').textContent).toContain('Waits no longer');
  expect(needsNumber()).toBe('2');
});

it('lists a workspace under Review for whoever is asked to look, opening what there is to look at, and says the holder where it stands', async () => {
  const review = (askedBy: string, people: readonly { principalId: string; name: string; said: 'lgtm' | 'changes' | null }[], left = { toLook: 9, again: false }) => ({ workspaceId: 'prices', projectId: 'storefront', version: 1, askedBy: { principalId: askedBy, name: askedBy === ME ? 'Maya' : 'Theo' }, askedAt: ago(10), people: people.map((person) => ({ ...person, ...left })) });
  const asked = account([{ id: 'prices', holders: ['theo'], color: 'green' }]), me = { principalId: ME, name: 'Maya', said: null };
  await show('/board', { ...asked, sources: { ...asked.sources, reviews: [review('theo', [me], { toLook: 2, again: true })] } });
  expect(row('prices').textContent).toContain('Theo asks you again: 2 files changed');
  await show('/board', { ...asked, sources: { ...asked.sources, reviews: [review('theo', [me])] } });
  expect(rows('Review')).toEqual(['prices']);
  expect(row('prices').textContent).toContain('Theo asks you to look at 9 files');
  await act(() => row('prices').querySelector<HTMLElement>('button')!.click());
  expect(open()).toBe('prices');
  expect(new URL(window.location.href).searchParams.get('panel')).toBe('review');

  const mine = (said: 'lgtm' | 'changes' | null): Account => {
    const next = account([{ id: 'prices', holders: [ME], phase: 'review' }]);
    return { ...next, sources: { ...next.sources, reviews: [review(ME, [{ principalId: 'theo', name: 'Theo Lind', said }])] } };
  };
  for (const [said, words] of [[null, 'Waits for Theo'], ['changes', 'Theo wants changes'], ['lgtm', 'LGTM from Theo']] as const) {
    await show('/board', mine(said));
    expect(rows('Review')).toEqual(['prices']);
    expect(row('prices').textContent).toContain(words);
  }
});

it('gives an automation’s question in a free workspace to whoever set it up, and to the Leads when they are gone', async () => {
  const nightly = (setUpBy: string | null): readonly Spec[] => [{ id: 'orders', waiting: [{ ...ask('q', 'Merge the order fix?', 5), automation: { name: 'Nightly orders', setUpBy } }] }];
  await show('/board', account(nightly(ME), DEFAULT_PROJECT_ROLES.contributor));
  expect(row('orders').textContent).toContain('Started by “Nightly orders”, not by a person');
  await show('/board', account(nightly('theo')));
  expect(rows('Needs you')).toEqual([]);
  await show('/board', account(nightly(null)));
  expect(rows('Needs you')).toEqual(['orders']);
});

it('puts a workspace off, opens the next, and brings it back on its time, on a change, on Undo or by hand', async () => {
  putOff.mockResolvedValue({ status: 'ok', value: { requests: [], later: [] } });
  const until = new Date(NOW + 2 * 60 * 60_000).toISOString(), since = ago(30);
  const aside = (later: { until: string | null; since: string }): Account => {
    const next = account(QUESTIONS);
    return { ...next, sources: { ...next.sources, waits: { requests: [], later: [{ workspaceId: 'opening', at: ago(0), ...later }] } } };
  };
  await show('/board?project=storefront&workspace=opening', account(QUESTIONS));
  await act(() => button('Put opening off').click());
  await act(async () => document.querySelector<HTMLElement>('[role="menuitem"][aria-label="Something changes"]')?.click());
  expect(putOff).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'opening', later: { until: null, since } });
  expect(open()).toBe('delivery');
  await change(aside({ until, since }));
  expect([rows('Needs you'), needsNumber()]).toEqual([['prices', 'delivery'], '2']);
  await act(async () => button('Undo').click());
  expect(putOff).toHaveBeenLastCalledWith({ workspaceId: 'opening', later: null });

  await act(() => button(/^Put off1/u).click());
  expect(rows('Put off')).toEqual(['opening']);
  await act(async () => button('Bring opening back').click());
  expect(putOff).toHaveBeenCalledTimes(3);

  // Its time comes.
  await pass(2 * 60 * 60_000 + 60_000);
  expect(rows('Needs you')).toContain('opening');
  // Put off until something changes, and its row's `since` is another.
  await change(aside({ until: null, since }));
  expect(rows('Needs you')).not.toContain('opening');
  await change(aside({ until: null, since: ago(500) }));
  expect(rows('Needs you')).toContain('opening');
});

it('offers this afternoon only in the morning, and Monday only when it isn’t tomorrow', () => {
  const labels = (day: number, hour: number): string[] => laterChoices(new Date(2026, 10, day, hour).getTime()).map(({ label }) => label);
  expect(labels(25, 9)).toEqual(['This afternoon', 'Tomorrow morning', 'Monday', 'Something changes']);
  expect(labels(29, 15)).toEqual(['Tomorrow morning', 'Something changes']);
  expect(new Date(laterChoices(new Date(2026, 10, 25, 9).getTime())[2]?.until ?? '')).toEqual(new Date(2026, 10, 30, 9));
});

it('shows a free workspace’s turn only to a role that may give it to somebody', async () => {
  const free: readonly Spec[] = [{ id: 'free' }, { id: 'mine', holders: [ME] }];
  await show('/board', account(free));
  expect(rows('Your turn')).toEqual(['free', 'mine']);
  await change(account(free, DEFAULT_PROJECT_ROLES.contributor));
  expect(rows('Your turn')).toEqual(['mine']);
});

it('keeps rows in place while somebody reads: new ones join the end of their group, and none under a moving pointer', async () => {
  await show('/board?project=storefront&workspace=delivery', account(QUESTIONS));
  expect(rows('Needs you')).toEqual(['prices', 'opening', 'delivery']);
  await pass(3_500);
  // The new one has waited longest: a sorted list would put it first.
  const more: readonly Spec[] = [...QUESTIONS, { id: 'oldest', waiting: [ask('q-oldest', 'Since this morning?', 300)] }];
  await change(account(more));
  expect(rows('Needs you')).toEqual(['prices', 'opening', 'delivery', 'oldest']);

  const list = container.querySelector('[data-return-scroll="waits"]');
  await act(() => { list?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); });
  const later = account([...more.filter(({ id }) => id !== 'opening'), { id: 'newest', waiting: [ask('q-new', 'Now?', 1)] }]);
  const notice = { id: 7, at: ago(1), actor: 'Theo', kind: 'handle.taken-over' as const, workspace: { workspaceId: 'labels', name: 'labels', projectId: 'storefront' } };
  await change({ ...later, sources: { ...later.sources, needsYou: { ...later.sources.needsYou, notices: [notice] } } });
  expect(rows('Needs you')).toEqual(['prices', 'opening', 'delivery', 'oldest']);
  expect(container.querySelector('[data-notice-row]')).toBeNull();
  await pass(3_000);
  expect(rows('Needs you')).toEqual(['prices', 'delivery', 'oldest', 'newest']);
  // What is only to know comes last.
  expect([...container.querySelectorAll('[data-waits] section[aria-label]')].at(-1)?.querySelector('[data-notice-row="7"]')).not.toBeNull();
});

it('goes on with J and back with K, but not from a field', async () => {
  await show('/board?project=storefront&workspace=prices', account(QUESTIONS));
  await key('j');
  expect(open()).toBe('opening');
  await key('j');
  expect(open()).toBe('delivery');
  await key('k');
  expect(open()).toBe('opening');
  const box = container.querySelector('textarea');
  if (!box) throw new Error('No message box');
  await key('j', box);
  expect(open()).toBe('opening');
});

it('opens the columns from every older link, and what waits from the Board’s plain address', async () => {
  for (const old of ['/board?group=state', '/board?group=phase&projects=storefront', '/board?show=graph', '/board?show=graph&group=project&project=storefront&workspace=prices']) {
    await show(old, account(QUESTIONS));
    await act(() => navigateProductUrl(new URL(old, window.location.origin), 'replace'));
    expect(container.querySelector('[data-column]'), old).not.toBeNull();
    expect(container.querySelector('[data-waits]'), old).toBeNull();
  }
  await act(() => button('Waits for you').click());
  expect(container.querySelector('[data-waits]')).not.toBeNull();
  expect(window.location.search).not.toContain('group');
  expect(window.location.search).not.toContain('show');
  await act(() => button('All work').click());
  expect(container.querySelector('[data-column]')).not.toBeNull();
});

it('✕ gives the room to all work on a computer and leads back to the list on a phone', async () => {
  await show('/board?project=storefront&workspace=prices', account(QUESTIONS));
  await act(() => closeBeside());
  expect(open()).toBeNull();
  expect(container.querySelector('[data-column]')).not.toBeNull();

  vi.stubGlobal('innerWidth', 390);
  await show('/board?project=storefront&workspace=prices', account(QUESTIONS));
  await act(() => navigateProductUrl(new URL('/board?project=storefront&workspace=prices', window.location.origin), 'replace'));
  await act(() => button('Board', container.querySelector('[data-board-bar]') ?? container).click());
  expect(window.location.pathname + window.location.search).toBe('/board');
  expect(container.querySelector('[data-waits]')).not.toBeNull();
});

it('archives all merged work in one go and brings it back with one Undo; an epic with parts left stays', async () => {
  const restored: StackRestack = { moved: [], kept: [] };
  const undone: string[] = [];
  onArchive.mockImplementation(async (id) => ({ stays: null, done: Promise.resolve(restored), undo: async () => { undone.push(id); return restored; } }));
  await show('/board?project=storefront&workspace=prices', account([...QUESTIONS,
    { id: 'club', phase: 'ship', pulls: [pull(7, 'merged')], goal: { met: 2, total: 5 } }, { id: 'one', phase: 'ship', pulls: [pull(8, 'merged')], goal: { met: 3, total: 3 } }, { id: 'two', phase: 'review', pulls: [pull(9, 'merged')] },
    { id: 'goes-on', phase: 'code', pulls: [pull(10, 'merged')] }]));
  expect(rows('Merged').sort()).toEqual(['club', 'one', 'two']);
  expect(row('club').textContent).toContain('2 of 5 requirements met');
  // Work that went on after its merge waits as any other.
  expect(rows('Your turn')).toEqual(['goes-on']);
  await act(async () => button('Archive 2').click());
  expect(onArchive.mock.calls.map(([id]) => id).sort()).toEqual(['one', 'two']);
  expect(document.querySelector('[data-stack-toast]')?.textContent).toContain('2 archived');
  await act(async () => button('Undo').click());
  expect(undone.sort()).toEqual(['one', 'two']);
});

it('names what could not be archived, and offers no archiving to a role that may not', async () => {
  const merged: readonly Spec[] = [{ id: 'one', phase: 'ship', pulls: [pull(8, 'merged')] }, { id: 'two', phase: 'ship', pulls: [pull(9, 'merged')] }];
  onArchive.mockImplementation(async (id) => id === 'one' ? { stays: null, done: Promise.resolve({ moved: [], kept: [] }), undo: async () => ({ moved: [], kept: [] }) } : undefined);
  await show('/board', account(merged));
  await act(async () => button('Archive all').click());
  expect(document.querySelector('[data-stack-toast]')?.textContent).toContain('1 archived. Not archived: two');

  const reader: ProjectRole = { ...DEFAULT_PROJECT_ROLES.lead, allowed: new Set([...DEFAULT_PROJECT_ROLES.lead.allowed].filter((action) => action !== 'workspace.archive')) };
  await change(account(merged, reader));
  expect(rows('Merged')).toHaveLength(2);
  expect(() => button(/^Archive/u)).toThrow();
});

it('says so when nothing waits, and that only some projects are shown', async () => {
  await show('/board', account([{ id: 'baking', color: 'green' }]));
  expect(container.textContent).toContain('Nothing waits for you');
  await show('/board', account([]));
  expect(container.textContent).toContain('No workspaces yet.');

  const two = account([...QUESTIONS, { id: 'belt', project: 'ovens', color: 'green' }]);
  await show('/board?projects=ovens', two);
  await act(() => navigateProductUrl(new URL('/board?projects=ovens', window.location.origin), 'replace'));
  expect(container.querySelector('[data-project-filter]')?.getAttribute('aria-label')).toBe('Project filter: Oven Ops');
  expect(container.textContent).toContain('Nothing waits for you here');
  await act(() => button('Show all projects').click());
  expect(rows('Needs you')).toHaveLength(3);
});
