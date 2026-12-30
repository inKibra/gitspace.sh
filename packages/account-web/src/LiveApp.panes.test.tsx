// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act, type ReactNode } from 'react';
import type * as React from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InspectorView } from '@gitspace/protocol';
import { accountDirectorySnapshotSchema, type AccountDirectorySnapshot } from '@gitspace/protocol/account-directory';
import { cloudProjectSummarySchema, cloudWorkspaceDefinitionSchema, type CloudWorkspaceDefinition } from '@gitspace/protocol/project-authority';
import { RuntimeSnapshotSchema, type RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import type * as Device from './device.js';
import { LiveApp } from './LiveApp.js';
import { liveNotices } from './live-notices.js';
import { navigateProductUrl, selectInspection, setProductRoute, viewWindowUrl } from './routes.js';

type Answer = { status: 'ok'; value: unknown } | { status: 'error'; error: unknown };
type Procedure = ((input: unknown) => Promise<Answer>) & { path: string };
type Input = { workspaceId?: string | null; after?: number | null; command?: { type: string; request?: { around?: string | null } } };

/** Every RPC the page makes, by procedure path and input; one a test gives no answer never answers. */
const rpc = vi.hoisted(() => {
  const calls: Array<{ path: string; input: Input }> = [];
  const answers = new Map<string, (input: Input) => unknown>();
  const nodes = new Map<string, object>();
  const node = (path: string): object => {
    const existing = nodes.get(path);
    if (existing) return existing;
    const created = new Proxy(function procedure() {}, {
      get: (_target, property) => property === 'path' ? path : typeof property === 'string' && property !== 'then' ? node(path ? `${path}.${property}` : property) : undefined,
      apply: (_target, _this, args: Input[]) => {
        const input = args[0] ?? {};
        calls.push({ path, input });
        const value = answers.get(path)?.(input);
        return value === undefined ? Promise.withResolvers<never>().promise : Promise.resolve({ status: 'ok', value });
      },
    });
    nodes.set(path, created);
    return created;
  };
  return { calls, answers, client: node('') };
});
const directory = vi.hoisted((): { current: unknown; changed: () => void } => ({ current: null, changed: () => {} }));
const device = vi.hoisted(() => ({ deviceId: 'device-a', userId: 'user-a', label: 'Test browser', publicKey: 'key', keyPair: {}, enrolledAt: 0, enrollUrl: 'https://example.gitspace.sh', canDelegate: false }));

vi.mock('./rpc-client.js', () => ({ homeRpcUrl: '/rpc', rpcClient: rpc.client }));
vi.mock('./device.js', async (importOriginal) => ({ ...await importOriginal<typeof Device>(), loadDevice: async () => device }));
vi.mock('./account-directory-transport.js', () => ({ accountDirectorySource: async function* (_after: number | null, signal: AbortSignal) {
  for (let cursor = 1; !signal.aborted; cursor++) {
    const next = Promise.withResolvers<void>();
    directory.changed = next.resolve;
    yield { status: 'ok', value: { type: 'snapshot', resource: 'account-directory', cursor, revision: cursor, previous: null, value: directory.current } };
    await next.promise;
  }
} }));
vi.mock('result-rpc/react', async () => {
  const { useEffect, useState } = await vi.importActual<typeof React>('react');
  return {
    ResultRpcProvider: ({ children }: { children: ReactNode }) => children,
    useResultRuntime: () => ({ cache: { key: (procedure: Procedure, input: unknown) => [procedure.path, JSON.stringify(input)] } }),
    useResultMutation: () => ({ state: 'idle', mutateAsync: async () => ({ status: 'error', error: new Error('No mutation runs in this test') }) }),
    useResultQuery: (procedure: Procedure, input: unknown, options: { enabled?: boolean } = {}) => {
      const enabled = options.enabled ?? true;
      const key = JSON.stringify([procedure.path, input]);
      const [read, setRead] = useState<{ key: string; state: object }>({ key, state: { state: 'pending', fetch: 'fetching' } });
      useEffect(() => {
        if (!enabled) return;
        let live = true;
        void procedure(input).then((answer) => {
          if (live) setRead({ key, state: answer.status === 'ok' ? { state: 'success', value: answer.value, fetch: 'idle' } : { state: 'failure', error: answer.error, fetch: 'idle' } });
        });
        return () => { live = false; };
      }, [key, enabled]);
      return { ...(read.key === key ? read.state : { state: 'pending', fetch: 'fetching' }), refetch: async () => {} };
    },
  };
});

const stamp = '2026-11-14T00:00:00.000Z';
const project = cloudProjectSummarySchema.parse({ id: 'crumb', name: 'Crumb & Co', lifecycle: 'active', repositoryReference: null, baseBranch: 'main', revision: 1, archivedAt: null, updatedAt: stamp });
const workspace = (id: string, archivedAt: string | null = null): CloudWorkspaceDefinition => cloudWorkspaceDefinitionSchema.parse({ id, projectId: project.id, kind: 'worktree', name: `Workspace ${id}`, branch: id, phase: 'code', sourceKind: 'base', sourceRef: 'main', lifecycle: archivedAt ? 'archived' : 'active', goalId: null, revision: 1, archivedAt, createdAt: stamp, updatedAt: stamp });
const listing = (workspaces: readonly CloudWorkspaceDefinition[]): AccountDirectorySnapshot => accountDirectorySnapshotSchema.parse({ projects: [project], workspaces: workspaces.map((entry) => ({ ...entry, cloudRuntime: true })), placements: [], machines: [], projectRevisions: { crumb: 1 } });
const inspection = (id: string): InspectorView => ({
  identity: { projectId: project.id, spaceId: id }, project, workspace: workspace(id), workspaces: [workspace('oven'), workspace('till')], machines: [], placement: null,
  overview: { projectId: project.id, spaceId: id, revision: 1, goal: null, workflow: null, rubric: null, changeGuide: null, journal: { entries: 0, openPhaseRunId: null, recent: [] }, review: { total: 0, unresolved: 0 } },
  artifacts: [], creation: null,
});
/** Each workspace's runtime as the cloud holds it. */
const runtimes = new Map<string, RuntimeSnapshot>();
const row = (id: string, ordinal: number, text: string) => ({ id: `${id}-${ordinal}`, ordinal, turnId: `${id}-turn`, turnStatus: 'done', truncated: false, contentBytes: 20, item: { id: `${id}-${ordinal}`, type: 'message', role: 'assistant', text } });

let root: Root;
let container: HTMLDivElement;
const reads = (path: string, id: string) => rpc.calls.filter((call) => call.path === path && call.input.workspaceId === id);
const pages = (id: string) => reads('runtime.session', id).filter((call) => call.input.command?.type === 'transcriptPage');
const wholeReads = (id: string) => [reads('runtime.watch', id).filter((call) => call.input.after === null).length, reads('inspector.view', id).length, reads('space.view', id).length];
const pane = (id: string) => container.querySelector<HTMLElement>(`[data-workspace-pane="${id}"]`);
const toasts = () => container.querySelector('section[aria-label="Notifications"]')?.textContent ?? '';
/** Goes to a workspace, by a link when `link` names what to see there, and waits until it shows its conversation. */
async function go(id: string, link: Record<string, string> = {}): Promise<void> {
  await act(async () => {
    selectInspection(project.id, id);
    if (Object.keys(link).length) {
      const url = new URL(window.location.href);
      for (const [name, value] of Object.entries(link)) url.searchParams.set(name, value);
      navigateProductUrl(url);
    }
  });
  await vi.waitFor(() => expect(pane(id)?.textContent).toContain(`Reply in ${id}`), { timeout: 20_000 });
}
/** The cloud changed a workspace's runtime and said so. */
async function change(id: string, documents: RuntimeSnapshot['documents'], conversations?: RuntimeSnapshot['conversations']): Promise<void> {
  const before = runtimes.get(id);
  if (!before) throw new Error(`No runtime ${id}`);
  const cursor = before.cursor + 1;
  runtimes.set(id, { ...before, cursor, documents, conversations: conversations ?? before.conversations });
  await act(async () => liveNotices.receive({ project: project.id, workspace: id, resource: 'runtime', version: cursor }));
  await vi.waitFor(() => expect(reads('runtime.watch', id).at(-1)?.input.after).toBe(cursor - 1));
}

vi.setConfig({ testTimeout: 60_000 });
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('indexedDB', new IDBFactory());
  if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  rpc.calls.length = 0;
  rpc.answers.clear();
  directory.current = listing([workspace('oven'), workspace('till')]);
  for (const id of ['oven', 'till']) runtimes.set(id, RuntimeSnapshotSchema.parse({ version: 1, projectId: project.id, workspaceId: id, cursor: 4, conversations: [{ id: `${id}-main`, parentId: null, title: 'Workspace agent', status: 'waiting', messages: [] }], tasks: [], attachments: [], questions: [], documents: {} }));
  rpc.answers.set('inspector.view', ({ workspaceId }) => workspaceId ? inspection(workspaceId) : undefined);
  rpc.answers.set('runtime.watch', ({ workspaceId, after }) => {
    const snapshot = runtimes.get(workspaceId ?? '');
    return snapshot && (after === null || after === undefined || after < snapshot.cursor) ? [{ type: 'snapshot', snapshot }] : [];
  });
  rpc.answers.set('runtime.session', ({ workspaceId: id, command }) => command?.type === 'transcriptPage' && id
    ? { transcriptPage: { generation: `${id}-generation`, revision: 4, hasBefore: false, hasAfter: false, total: 2, rows: [row(id, 1024, 'An earlier message'), row(id, 2048, `Reply in ${id}`)] } } : undefined);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  window.history.replaceState(null, '', `/?project=${project.id}&workspace=oven`);
  await act(async () => root.render(<LiveApp />));
  await vi.waitFor(() => expect(pane('oven')?.textContent).toContain('Reply in oven'), { timeout: 20_000 });
});
/** Loads the page again at `address`, with the answers set since. */
async function reopen(address: string): Promise<void> {
  await act(async () => root.unmount());
  root = createRoot(container);
  window.history.replaceState(null, '', address);
  await act(async () => root.render(<LiveApp />));
}
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

it.each([
  ['typed', { inputType: 'insertText', data: ' loaves' }],
  ['pasted', { inputType: 'insertFromPaste' }],
  ['written with an input method', { inputType: 'insertCompositionText', data: ' loaves', isComposing: true }],
])('keeps what is %s in the message box after ten idle seconds, though it puts the workspace into Recent', async (_how, input) => {
  const box = pane('oven')?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]');
  // A browser runs what React has pending between two listeners of one event.
  pane('oven')?.addEventListener('input', () => flushSync(() => {}), true);
  const write = (text: string, how: InputEventInit) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
    box?.dispatchEvent(new InputEvent('input', { bubbles: true, ...how }));
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  });
  await write('Six', { inputType: 'insertText', data: 'Six' });
  expect(box?.value).toBe('Six');
  const later = Date.now() + 11_000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(later);
  await write('Six loaves', input);
  now.mockRestore();
  expect(box?.value).toBe('Six loaves');
  expect(window.localStorage.getItem('gitspace.recent-sessions.v1')).toContain(String(later));
});

it('shows a kept workspace again as it was left: the same page, its Inspector open, nothing read whole again', async () => {
  await act(async () => pane('oven')?.querySelector<HTMLButtonElement>('button[aria-label="Open Inspector"]')?.click());
  const [left, transcript, inspector] = [pane('oven'), pane('oven')?.querySelector('[data-virtual-transcript]'), pane('oven')?.querySelector('aside[aria-label="Inspector"]')];
  expect(inspector).toBeTruthy();
  const before = { whole: wholeReads('oven'), pages: pages('oven').length };
  expect(before.whole).toEqual([1, reads('inspector.view', 'oven').length, 1]);
  await go('till');
  expect(pane('oven')?.className).toBe('hidden');
  expect(pane('oven')?.inert).toBe(true);
  await go('oven');
  expect(pane('oven')).toBe(left);
  expect(pane('oven')?.className).not.toBe('hidden');
  expect(pane('oven')?.querySelector('[data-virtual-transcript]')).toBe(transcript);
  expect(pane('oven')?.querySelector('aside[aria-label="Inspector"]')).toBe(inspector);
  expect({ whole: wholeReads('oven'), pages: pages('oven').length }).toEqual(before);
});

it('opens a workspace with the app chosen for it, once: closed, it stays closed', async () => {
  await act(async () => { directory.current = listing([workspace('oven'), { ...workspace('till'), opensWith: 'oven-fleet' }]); directory.changed(); });
  await go('till');
  const inspector = () => pane('till')?.querySelector('aside[aria-label="Inspector"]') ?? null;
  await vi.waitFor(() => expect(inspector()).toBeTruthy());
  expect(pane('oven')?.querySelector('aside[aria-label="Inspector"]')).toBeNull();
  await act(async () => pane('till')?.querySelector<HTMLButtonElement>('button[aria-label="Open Inspector"]')?.click());
  expect(inspector()).toBeNull();
  await act(async () => { directory.current = listing([workspace('oven'), { ...workspace('till'), opensWith: 'scores', revision: 2 }]); directory.changed(); });
  expect(inspector()).toBeNull();
});

it('keeps the workspace through Settings and the account’s other pages, quiet under them', async () => {
  await act(async () => pane('oven')?.querySelector<HTMLButtonElement>('button[aria-label="Open Inspector"]')?.click());
  const left = pane('oven');
  const before = { whole: wholeReads('oven'), pages: pages('oven').length };
  for (const route of ['settings', 'projects', 'machines'] as const) {
    await act(async () => navigateProductUrl(setProductRoute(new URL('/', window.location.origin), route)));
    expect([pane('oven')?.className, pane('oven')?.inert]).toEqual(['hidden', true]);
    await go('oven');
    expect(pane('oven')).toBe(left);
    expect(pane('oven')?.querySelector('aside[aria-label="Inspector"]')).toBeTruthy();
  }
  expect({ whole: wholeReads('oven'), pages: pages('oven').length }).toEqual(before);
});

it('shows an agent’s next failure after one was dismissed, though it says the same and the run between was never seen', async () => {
  const fail = (id: string, reply: string) => change(id, {}, [{ id: `${id}-main`, parentId: null, title: 'Workspace agent', status: 'failed', error: 'The provider refused the request (HTTP 401).', messages: [{ id: reply, role: 'assistant', content: [], createdAt: stamp }] }]);
  const dismiss = () => act(async () => container.querySelector<HTMLButtonElement>('section[aria-label="Notifications"] button[aria-label="Dismiss"]')?.click());
  await go('till');
  await go('oven');
  for (const id of ['oven', 'till']) await fail(id, 'first');
  await vi.waitFor(() => expect(toasts()).toContain('HTTP 401'));
  await dismiss();
  expect(toasts()).not.toContain('HTTP 401');
  await go('till');
  expect(toasts()).toContain('HTTP 401');
  await go('oven');
  expect(toasts()).not.toContain('HTTP 401');
  await fail('oven', 'second');
  await vi.waitFor(() => expect(toasts()).toContain('HTTP 401'));
});

it.each([['member', false], ['owner', true]] as const)('offers New project to a person who may create one: a team %s', async (accountRole, offered) => {
  const user = { version: 1, revision: 2, onboardingComplete: true, profile: { displayName: 'Maya', handle: 'maya' }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
  rpc.answers.set('settings.state', () => ({ user, runtime: { generation: 1, content: '', checksum: '', updatedAt: stamp, updatedBy: 'browser' }, git: null, accountId: 'maya', principalId: 'mina', accountRole }));
  await reopen('/projects');
  await vi.waitFor(() => expect(container.querySelector('h1')?.textContent).toContain('Projects'));
  const offers = () => [...container.querySelectorAll('button')].some((button) => button.textContent === 'New project');
  if (offered) await vi.waitFor(() => expect(offers()).toBe(true));
  else expect(offers()).toBe(false);
});

it.each([
  ['the Board', true, '/board'],
  ['first-time setup while that isn’t done', false, '/'],
] as const)('opens on %s', async (_page, onboardingComplete, pathname) => {
  const user = { version: 1, revision: 2, onboardingComplete, profile: { displayName: 'Maya', handle: 'maya' }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
  rpc.answers.set('settings.state', () => ({ user, runtime: { generation: 1, content: '', checksum: '', updatedAt: stamp, updatedBy: 'browser' }, git: null, accountId: 'maya', principalId: 'maya', accountRole: 'owner' }));
  // Again and again: with its settings and projects at hand, the page goes on before all of it follows the address.
  for (let opened = 0; opened < 5; opened++) {
    await reopen('/');
    await vi.waitFor(() => {
      if (pathname === '/board') expect(container.querySelector('[data-board]')).not.toBeNull();
      else expect(container.textContent).not.toContain('Opening your GitSpace account…');
    }, { timeout: 5_000 });
    expect(window.location.pathname).toBe(pathname);
  }
});

it('names the browser’s tab after the workspace it shows, and leaves a file’s own window its name', async () => {
  await go('till');
  expect(document.title).toBe('Workspace till · GitSpace');
  await go('oven');
  expect(document.title).toBe('Workspace oven · GitSpace');
  // A new name shows at once.
  await act(async () => { directory.current = listing([{ ...workspace('oven'), name: 'Bigger oven' }, workspace('till')]); directory.changed(); });
  expect(document.title).toBe('Bigger oven · GitSpace');
  await act(async () => selectInspection(project.id, null));
  expect(document.title).toBe('Crumb & Co · GitSpace');
  await act(async () => navigateProductUrl(new URL('/board', window.location.href)));
  expect(document.title).toBe('GitSpace');
  // The viewer names its window; the workspace around it, which loads after, leaves that alone.
  const file = viewWindowUrl(project.id, 'till', { uri: 'drive://workspace/menu.html' });
  document.title = 'menu.html · GitSpace';
  await reopen(`${file.pathname}${file.search}`);
  await vi.waitFor(() => expect(pane('till')?.textContent).toContain('Workspace till'), { timeout: 20_000 });
  expect(document.title).toBe('menu.html · GitSpace');
});

it('keeps Starred and Recent over the list while it scrolls, at their own height, each row with the menu every row has', async () => {
  rpc.answers.set('people.stars', () => ({ workspaceIds: ['oven', 'till'] }));
  await reopen(`/?project=${project.id}&workspace=oven`);
  await vi.waitFor(() => expect(container.querySelector('[data-sidebar-sticky-shortcuts]')?.textContent).toContain('Workspace till'));
  expect([...container.querySelector('[data-sidebar-sticky-shortcuts]')?.classList ?? []]).toEqual(expect.arrayContaining(['shrink-0', 'sticky', 'max-h-[38vh]']));
  const shortcut = container.querySelector('[data-workspace-shortcut="till"]');
  expect(shortcut?.querySelector('button[aria-label="Space actions for Workspace till"]')).not.toBeNull();
  expect(shortcut?.querySelector('button[aria-label^="Remove star"], button[aria-label^="Star "]')).toBeNull();
});

it('keeps a hidden workspace current and quiet: its toast waits for it, and the address bar’s message is not its own', async () => {
  await go('till', { entry: '512' });
  const linked = (id: string) => pages(id).filter((call) => call.input.command?.request?.around === 'ordinal:512').length;
  await vi.waitFor(() => expect(linked('till')).toBe(1));
  expect(linked('oven')).toBe(0);
  await change('oven', { 'gitspace.status': { summary: emptyWorkspaceStatus, cloud: { version: null, conflicts: ['src/orders.ts'] }, machines: [] } });
  await act(async () => {});
  expect(toasts()).not.toContain('Workspace merge conflicts');
  await go('oven');
  expect(new URL(window.location.href).searchParams.has('entry')).toBe(false);
  expect(toasts()).toContain('src/orders.ts');
  expect(wholeReads('oven')[0]).toBe(1);
});

it('jumps to a message a link names in a kept workspace, each time a link names it', async () => {
  const linked = () => pages('oven').filter((call) => call.input.command?.request?.around === 'ordinal:512').length;
  for (const times of [1, 2]) {
    await go('till');
    await go('oven', { entry: '512' });
    await vi.waitFor(() => expect(linked()).toBe(times));
  }
});

it('drops a hidden workspace once it is archived', async () => {
  await go('till');
  expect(pane('oven')).not.toBeNull();
  directory.current = listing([workspace('oven', stamp), workspace('till')]);
  await act(async () => directory.changed());
  await vi.waitFor(() => expect(pane('oven')).toBeNull());
  expect(pane('till')).not.toBeNull();
});
