// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import { RuntimeMachineIdSchema, RuntimeSnapshotSchema, type RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { emptyWorkspaceStatus, type WaitingItem } from '@gitspace/protocol-workspace';
import type { InspectorOverview } from '@gitspace/protocol';
import { verticalSliceFixture } from '../App.js';
import { WorkspaceServicesContext, type WorkspaceServiceRecord } from '../blocks/InteractiveFrames.js';
import { GitSpaceShell, type GitSpaceShellProps } from '../GitSpaceShell.js';
import { InboxSourcesContext } from '../inbox/index.js';
import type { InboxSources } from '../inbox/model.js';
import { PaneContext } from '../pane.js';
import type * as Synchronization from '../SynchronizationProvider.js';
import type { DriveFileView } from './DriveSurface.js';
import { inspectorWaits, InspectorWaitsProvider } from './InspectorWaits.js';
import { keepLastPage } from './mini-map.js';
import { MiniMap } from './MiniMap.js';

const listFiles = vi.hoisted(() => vi.fn());
const values = vi.hoisted(() => ({ known: 0, asked: 0 }));
const project = vi.hoisted(() => ({ changes: null as number | null }));
vi.mock('../SynchronizationProvider.js', async (importOriginal) => ({ ...await importOriginal<typeof Synchronization>(), useProjectChanges: () => project.changes }));
vi.mock('../rpc-client.js', () => ({ homeRpcUrl: '/rpc', rpcClient: { inspector: { artifacts: { list: listFiles } }, workspace: { data: { list: 'values' } } }, stepUpRpcClient: () => ({}) }));
// What an open Inspector read of the workspace's values, if it did; `asked`: how often the card asked for them itself.
vi.mock('result-rpc/react', () => ({ useResultQuery: (_procedure: unknown, _input: unknown, options?: { enabled?: boolean }) => {
  if (options?.enabled !== false) values.asked += 1;
  return values.known ? { state: 'success', value: { values: Array.from({ length: values.known }) } } : { state: 'pending' };
} }));

const { id: workspaceId, projectId } = verticalSliceFixture.workspace, stamp = '2026-12-27T09:00:00.000Z';
const file = (path: string, more: Partial<DriveFileView> = {}): DriveFileView => ({ url: `drive://workspace/${path}`, path, hash: `sha256:${'a'.repeat(64)}`, size: 400_000, mediaType: null, scope: 'workspace', workspaceId, writtenAt: stamp, ...more });
const overview: InspectorOverview = { projectId, spaceId: workspaceId, revision: 1, goal: null, workflow: null, rubric: null, changeGuide: null, journal: { entries: 0, openPhaseRunId: null, recent: [] }, review: { total: 0, unresolved: 0 } };
const machineId = RuntimeMachineIdSchema.parse('build-box');
const service = (name: string): WorkspaceServiceRecord => ({ machineId, attachmentId: 'at-1', generation: 1, available: true, service: { name, source: 'declared', terminalName: name, state: 'ready', url: null, machineUrl: null, ports: [] } });
const snapshotOf = (more: { online?: boolean; status?: 'idle' | 'running' } = {}): RuntimeSnapshot => RuntimeSnapshotSchema.parse({
  version: 1, projectId, workspaceId, cursor: 1, tasks: [], questions: [], documents: {},
  conversations: [{ id: 'main', parentId: null, title: 'Main', status: more.status ?? 'idle', messages: [] }],
  attachments: more.online === undefined ? [] : [{ projectId, workspaceId, attachmentId: 'at-1', machineId, generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['service'], updatedAt: stamp, online: more.online }],
});
const inbox = (items: readonly WaitingItem[]): InboxSources => {
  const row: WorkspaceStatusRow = { projectId, workspaceId, status: emptyWorkspaceStatus, preview: null, waiting: { items: [...items], more: 0 }, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since: null, holders: ['maya'] };
  return { rows: [row], directory: null, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer: 'maya', managesStorage: true, sponsors: new Map(), waits: null, reviews: [], needsYou: { items: [], notices: [], settings: [], unread: [] } };
};
const setupFailed: WaitingItem = { kind: 'setup-failed', key: 'setup', since: stamp, title: 'Oven sensors', characters: 12, machineId, phase: 'checks', runId: null, lastLine: 'fnm: command not found' };

let root: Root, container: HTMLDivElement, width: number;
let files: DriveFileView[], sources: InboxSources, snapshot: RuntimeSnapshot, onScreen: boolean;
const listServices = vi.fn(async (): Promise<readonly WorkspaceServiceRecord[]> => []);
const services = { list: listServices, act: async () => [] };
const resolveFile = vi.fn(async (uri: string) => ({ url: `https://files.example/${uri.split('/').at(-1)}`, downloadUrl: '', size: 1, mediaType: 'image/jpeg', expiresAt: '2099-01-01T00:00:00.000Z' }));
const inspector = vi.fn<NonNullable<GitSpaceShellProps['renderInspector']>>((_close, view, resource) => <p data-view={typeof view === 'object' ? `app ${view.app}` : view} data-uri={resource && 'uri' in resource ? resource.uri : undefined}>Inspector</p>);
const show = () => act(async () => {
  root.render(<PaneContext.Provider value={{ search: onScreen ? '' : null, root: { current: null } }}><InboxSourcesContext.Provider value={sources}><InspectorWaitsProvider place={{ projectId, workspaceId, phase: 'code' }} overview={overview} archived={false}><WorkspaceServicesContext.Provider value={services}>
    <GitSpaceShell {...verticalSliceFixture} resolveResourceFile={resolveFile} renderInspector={inspector}
      renderClosedInspector={(shown, onOpen) => <MiniMap shown={shown} snapshot={snapshot} files={files} live generation={1} onOutdated={async () => {}} onOpen={onOpen} />} />
  </WorkspaceServicesContext.Provider></InspectorWaitsProvider></InboxSourcesContext.Provider></PaneContext.Provider>);
});
const card = () => container.querySelector('[data-mini-map="card"]');
const icons = () => container.querySelector('[data-mini-map="icons"]');
const lines = () => [...card()?.querySelectorAll('button:not([data-fold])') ?? []].map((button) => button.getAttribute('aria-label') ?? button.textContent);
const press = async (name: string) => {
  const button = [...container.querySelectorAll('button')].find((candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent) === name);
  if (!button) throw new Error(`No button ${name}`);
  const frame = Promise.withResolvers<number>();
  await act(async () => { button.click(); requestAnimationFrame(frame.resolve); await frame.promise; });
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  width = 1100;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
  window.localStorage.clear();
  listFiles.mockReset(); listServices.mockReset(); listServices.mockResolvedValue([]); resolveFile.mockClear(); inspector.mockClear();
  files = [file('notes/plan.md')]; sources = inbox([]); snapshot = snapshotOf(); onScreen = true; values.known = 0; values.asked = 0; project.changes = null;
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('shows what waits, the apps, the newest files and what runs, and a click opens the Inspector there', async () => {
  files = [
    file('notes/plan.md', { writtenAt: '2026-12-27T08:00:00.000Z' }), file('apps/oven-fleet.html'), file('data/ovens.json'),
    file('browser/captures/c1/image.jpg', { mediaType: 'image/jpeg' }), file('browser/captures/c1/thumbnail.jpg', { mediaType: 'image/jpeg' }), file('pictures/poster.png', { mediaType: 'image/png', writtenAt: '2026-12-27T07:00:00.000Z' }),
  ];
  sources = inbox([setupFailed]); snapshot = snapshotOf({ online: true }); listServices.mockResolvedValue([service('storefront')]);
  keepLastPage(workspaceId, 'files');
  await show();
  // Only the capture has a small picture; the large poster is named, and data files are left out.
  expect(lines()).toEqual(['Back to Files', 'For you: Setup failed: fnm: command not found', expect.stringMatching(/^Screenshot/u), 'Oven fleet', 'plan.md', 'poster.png', 'storefrontservice']);
  expect(resolveFile.mock.calls.map(([uri]) => uri)).toEqual(['drive://workspace/browser/captures/c1/thumbnail.jpg']);
  await press('For you: Setup failed: fnm: command not found');
  expect(container.querySelector('[data-view]')?.getAttribute('data-view')).toBe('environment');
  expect(card()).toBeNull();
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Inspector');
  await press('Open Inspector');
  await press('plan.md');
  expect(container.querySelector('[data-uri]')?.getAttribute('data-uri')).toBe('drive://workspace/notes/plan.md');
  await press('Open Inspector');
  // Back to a page, not to the file that was open when the button closed it.
  await press('Back to Files');
  expect(container.querySelector('[data-view]')?.getAttribute('data-view')).toBe('files');
  expect(container.querySelector('[data-uri]')).toBeNull();
});

it('puts the apps first among the icons, goes back to them, and opens the app its line names', async () => {
  files = [file('apps/tasting-notes.html'), file('apps/oven-fleet.html')];
  keepLastPage(workspaceId, 'app');
  await show();
  expect(lines()).toEqual(['Back to Apps', 'Oven fleet', 'Tasting notes']);
  await press('Tasting notes');
  expect(container.querySelector('[data-view]')?.getAttribute('data-view')).toBe('app tasting-notes');
  await press('Open Inspector');
  await press('Fold away');
  const pages = () => [...icons()?.querySelectorAll('button') ?? []].map((button) => button.getAttribute('aria-label'));
  expect(pages().slice(0, 2)).toEqual(['Apps', 'Goal']);
  // The Data page shows once the Inspector read that there are values; the card doesn't ask.
  expect(pages()).not.toContain('Data');
  values.known = 2;
  await show();
  expect(pages()).toContain('Data');
  expect(values.asked).toBe(0);
});

it('stays folded in every workspace until it is opened, and reads nothing meanwhile', async () => {
  snapshot = snapshotOf({ online: true });
  await show();
  await press('Fold away');
  expect(card()).toBeNull();
  expect(icons()).not.toBeNull();
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Fold out');
  // The page is opened anew, by the same person.
  await act(async () => root.unmount());
  root = createRoot(container); listServices.mockClear(); resolveFile.mockClear();
  files = [file('browser/captures/c1/thumbnail.jpg', { mediaType: 'image/jpeg' })];
  await show();
  onScreen = false; await show(); onScreen = true; await show();
  expect(icons()).not.toBeNull();
  expect([listFiles, listServices, resolveFile].map((read) => read.mock.calls.length)).toEqual([0, 0, 0]);
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  listFiles.mockResolvedValue({ status: 'ok', value: { artifacts: [file('notes/new.md')], scopes: [] } });
  await press('Fold out');
  expect(lines()).toEqual(['Open Goal', 'new.md']);
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  expect(card()).not.toBeNull();
});

it('is only the icons where there is nothing to show, and does not take more room when something comes', async () => {
  files = [];
  await show();
  expect(card()).toBeNull();
  expect(icons()?.querySelector('[data-fold]')).toBeNull();
  sources = inbox([setupFailed]);
  await show();
  expect(card()).toBeNull();
  await press('Environment, 1 for you');
  expect(container.querySelector('[data-view]')?.getAttribute('data-view')).toBe('environment');
});

it('keeps the order of the files while an agent works, until the workspace is opened again', async () => {
  files = [file('notes/first.md')];
  await show();
  files = [file('notes/second.md', { writtenAt: '2026-12-27T10:00:00.000Z' }), ...files];
  await show();
  expect(lines()).toEqual(['Open Goal', 'first.md']);
  expect(listFiles).not.toHaveBeenCalled();
  listFiles.mockResolvedValue({ status: 'ok', value: { artifacts: files, scopes: [] } });
  onScreen = false; await show(); onScreen = true; await show();
  expect(lines()).toEqual(['Open Goal', 'second.md', 'first.md']);
});

it('lists an app an agent makes while the Inspector is closed, and leaves the files where they are', async () => {
  files = [file('notes/first.md')];
  await show();
  expect(lines()).toEqual(['Open Goal', 'first.md']);
  listFiles.mockResolvedValue({ status: 'ok', value: { artifacts: [file('apps/oven-fleet.html'), file('notes/second.md', { writtenAt: '2026-12-27T10:00:00.000Z' }), ...files], scopes: [] } });
  // Its write to the drive is a change of the project.
  project.changes = 1;
  await show();
  expect(lines()).toEqual(['Open Goal', 'Oven fleet', 'first.md']);
  await show();
  expect(listFiles).toHaveBeenCalledTimes(1);
  // Folded, the card reads nothing until it is folded out.
  await press('Fold away');
  project.changes = 2;
  await show();
  expect(listFiles).toHaveBeenCalledTimes(1);
});

it('asks no machine that is not connected, and asks again when a turn ends', async () => {
  snapshot = snapshotOf({ online: false });
  await show();
  expect(listServices).not.toHaveBeenCalled();
  snapshot = snapshotOf({ online: true, status: 'running' });
  await show();
  expect(listServices).toHaveBeenCalledTimes(1);
  listServices.mockResolvedValue([service('storefront')]);
  snapshot = snapshotOf({ online: true });
  await show();
  expect(listServices).toHaveBeenCalledTimes(2);
  expect(lines()).toContain('storefrontservice');
});

it('leaves a narrow page to the Inspector button, which carries the number and opens there', async () => {
  width = 700; sources = inbox([setupFailed]); snapshot = snapshotOf({ online: true });
  await show();
  expect(container.querySelector('[data-mini-map]')).toBeNull();
  expect(listServices).not.toHaveBeenCalled();
  await press('Open Inspector, 1 for you');
  expect(container.querySelector('[data-view]')?.getAttribute('data-view')).toBe('environment');
});

it('lists what the Inspector settles and leaves the questions to the conversation, and no requirement once the goal changed', () => {
  const conversation = { id: 'main', agent: null }, place: Parameters<typeof inspectorWaits>[1] = { projectId, workspaceId, phase: 'review' };
  const asked = inbox([
    { kind: 'ask', key: 'ask', since: stamp, title: 'Rye or spelt?', characters: 13, conversation, choices: [] },
    { kind: 'plan', key: 'plan', since: stamp, title: 'Winter menu', characters: 11, conversation, choices: [] },
  ]);
  const reviewed: InboxSources = { ...asked, reviews: [{ workspaceId, projectId, version: 1, askedBy: { principalId: 'theo', name: 'Theo Lind' }, askedAt: stamp, people: [{ principalId: 'maya', name: 'Maya Park', said: null, toLook: 3, again: false }] }] };
  const goal: NonNullable<InspectorOverview['goal']> = { projectId, spaceId: workspaceId, id: 'goal', revision: 1, title: 'The winter menu', summary: '', phase: 'code', createdAt: stamp, updatedAt: stamp, updatedBy: 'agent',
    requirements: [{ id: 'noon', title: 'Orders close at noon', description: '', required: true, status: 'review', workflowNodeId: null, criterionId: null, evidence: [] }] };
  const waits = (met: number) => inspectorWaits({ ...reviewed, rows: reviewed.rows.map((row) => ({ ...row, goal: { title: goal.title, emoji: null, met, ready: 0, total: 1, step: null } })) }, place, { ...overview, goal }, Date.parse(stamp)).map(({ text, page, tab }) => [text, page, tab]);
  const both = [['Plan to approve: Winter menu', 'goal', 'goal'], ['Theo asks you to look at 3 files', 'review', 'files']];
  expect(waits(0)).toEqual([...both, ['To accept: Orders close at noon', 'goal', 'goal']]);
  // Somebody accepted it since the page read the goal.
  expect(waits(1)).toEqual(both);
  expect(inspectorWaits({ ...reviewed, viewer: 'mina' }, place, { ...overview, goal }, Date.parse(stamp))).toEqual([]);
});
