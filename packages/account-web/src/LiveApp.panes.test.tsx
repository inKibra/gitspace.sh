// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act, type ReactNode } from 'react';
import type * as React from 'react';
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
import { navigateProductUrl, selectInspection } from './routes.js';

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
async function change(id: string, documents: RuntimeSnapshot['documents']): Promise<void> {
  const before = runtimes.get(id);
  if (!before) throw new Error(`No runtime ${id}`);
  const cursor = before.cursor + 1;
  runtimes.set(id, { ...before, cursor, documents });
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
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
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
