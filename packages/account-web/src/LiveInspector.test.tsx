// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InspectorView } from '@gitspace/protocol';
import type { WorkspaceEnvironmentView } from '@gitspace/protocol/rpc-contract';
import { emptyLifecycleState } from '@gitspace/protocol-environment';
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import type * as Synchronization from './SynchronizationProvider.js';
import type { WorkspaceView } from './GitSpaceShell.js';
import { LiveInspector, RuntimeInspector } from './LiveApp.js';
import { Toasts } from './toasts.js';
import { RuntimeSnapshotSchema, SessionControlSchema } from '@gitspace/protocol-runtime';
import { getSyncedTraceInputSchema, type SyncedTraceRecord } from '@gitspace/protocol/trace-sync';
import type { InspectorProps } from './inspector/Inspector.js';

type Read = { state: 'success'; value: unknown; fetch: 'idle'; refetch: () => Promise<unknown> } | { state: 'pending'; fetch: 'idle'; refetch: () => Promise<unknown> };
// result-rpc keeps one cache entry per procedure and input: an unchanged request keeps serving the same accepted value.
const queries = vi.hoisted(() => new Map<string, Read>());
/** Every query the Inspector declared, and whether it was to be read. */
const asked = vi.hoisted((): Array<{ procedure: string; enabled: boolean }> => []);
const runtimeSession = vi.hoisted(() => vi.fn());
const markSectionRead = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted((): { current: Synchronization.Viewer | null } => ({ current: null }));
vi.mock('./rpc-client.js', () => ({
  homeRpcUrl: '/rpc',
  rpcClient: {
    inspector: { overview: 'overview', artifacts: { list: 'artifacts' }, journal: { list: 'journal' }, traces: { list: 'traces', get: 'trace' }, review: { list: 'threads' }, guide: { markSectionRead } },
    workspace: { data: { list: 'data' } },
    automations: { list: 'automations', exceptions: { list: 'automation-exceptions' } },
    environment: { get: 'environment' },
    runtime: { snapshot: 'snapshot', session: runtimeSession },
  },
}));
vi.mock('result-rpc/react', () => ({
  ResultRpcProvider: () => null,
  useResultMutation: vi.fn(),
  useResultRuntime: () => ({}),
  useResultQuery: (procedure: string, input: unknown, options: { enabled?: boolean } = {}) => {
    // As the real client does, a query's input is checked even while it is not to be read.
    if (procedure === 'trace') getSyncedTraceInputSchema.parse(input);
    asked.push({ procedure, enabled: options.enabled ?? true });
    return queries.get(`${procedure} ${JSON.stringify(input)}`) ?? queries.get(procedure) ?? { state: 'pending', fetch: 'idle', refetch: async () => {} };
  },
}));
vi.mock('./SynchronizationProvider.js', async () => ({
  SynchronizationProvider: () => null,
  useAccountMachines: () => ({ state: 'pending', refetch: async () => {} }),
  useProjectChanges: () => null,
  useAccountDirectorySnapshot: () => ({ value: undefined }),
  useEnvironmentSynchronization: () => ({ value: undefined }),
  useViewer: () => viewer.current,
  useEventRefresh: (await vi.importActual<typeof Synchronization>('./SynchronizationProvider.js')).useEventRefresh,
}));
vi.mock('./useRepositoryTree.js', () => ({ useRepositoryTree: () => ({ state: 'pending', fetch: 'idle', refetch: async () => {} }) }));
vi.mock('./environment/EnvironmentView.js', () => ({ EnvironmentView: () => <p>Environment ready</p> }));
vi.mock('./inspector/index.js', () => ({ Inspector: ({ overview: shown, environment, usage, reviewerId, onMarkGuideSectionRead, journalTranscript }: Pick<InspectorProps, 'overview' | 'environment' | 'usage' | 'reviewerId' | 'onMarkGuideSectionRead' | 'journalTranscript'>) => <><p>Inspector overview for {shown.spaceId}</p><p>Reviewing as {reviewerId}</p>{journalTranscript}{environment?.(() => {}, () => {})}<button onClick={usage.load}>Load usage</button><button onClick={() => void onMarkGuideSectionRead?.('section', 1, 'a'.repeat(40))}>Mark read</button>{usage.report ? <p>Session cost: {usage.report.totalsDeep.costUsd}</p> : null}</> }));

const overview = (revision: number): InspectorView['overview'] => ({
  projectId: 'project', spaceId: 'workspace', revision,
  goal: null, workflow: null, rubric: null, changeGuide: null,
  journal: { entries: 0, openPhaseRunId: null, recent: [] },
  review: { total: 0, unresolved: 0 },
});
const environment: WorkspaceEnvironmentView = {
  spaceId: 'workspace', projectId: 'project',
  bundleJson: JSON.stringify({ version: 1, defaultProfile: 'base', profiles: { base: { checks: [], secrets: [], values: [] } }, checks: {}, values: {}, browser: { origins: [] } }),
  selectedProfile: 'base', effective: { name: 'base', checks: [], secrets: [], values: [], notes: [] },
  configuredSecrets: [], secretMetadata: [], askedSecrets: [], shells: [], shellOffers: [], values: { global: {}, project: {}, workspace: {}, effective: {} },
  executions: [], browserOriginsRevision: null, lifecycleRetired: false, browserSites: [], runs: [], lifecycle: emptyLifecycleState('project', 'workspace'),
};
const scope = (possessedBy: string, generation: number): WorkspaceView => ({
  kind: 'workspace', id: 'workspace', projectId: 'project', projectName: 'Project', name: 'Work', branch: 'work', phase: 'code',
  generation, possessedBy, holder: { kind: 'cloud' }, status: emptyWorkspaceStatus, closedAt: null,
  relations: { dependsOn: [], relatedTo: [], stackedOn: null }, stack: { waitsOn: [], blocks: [], findings: [], position: null },
});
let root: Root;
let container: HTMLDivElement;
type Load = { possessedBy?: string; generation?: number; refreshToken?: number };
const runtimeContext = ({ possessedBy = '', generation = 0, refreshToken = 0 }: Load) => {
  const snapshotRead = queries.get('snapshot');
  return {
    snapshot: RuntimeSnapshotSchema.parse(snapshotRead?.state === 'success' ? snapshotRead.value : { version: 1, projectId: 'project', workspaceId: 'workspace', cursor: refreshToken, conversations: [{ id: 'main', parentId: null, title: 'Main', status: 'idle', messages: [] }], tasks: [], attachments: [], questions: [], documents: {} }),
    conversationId: 'main', sessionId: 'main', turns: [], scope: scope(possessedBy, generation), workspaces: [], onClose: () => {}, onOpenTerminal: () => {}, onAskAgent: async () => {},
  };
};
const render = (load: Load) => {
  const context = runtimeContext(load);
  root.render(<Toasts><LiveInspector projectId="project" spaceId="workspace" generation={context.scope.generation} reviewerId="principal" sessionId="main" scope={context.scope} workspaces={[]} onSelectWorkspace={() => {}} refreshToken={load.refreshToken ?? 0} onClose={() => {}} runtimeAvailable runtimeContext={context} /></Toasts>);
};
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  queries.clear();
  runtimeSession.mockReset();
  markSectionRead.mockReset();
  asked.length = 0;
  viewer.current = null;
  queries.set(`overview ${JSON.stringify({ spaceId: 'workspace', expectedGeneration: 0 })}`, { state: 'success', value: overview(1), fetch: 'idle', refetch: async () => {} });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it('keeps showing the cloud workspace Inspector when a cache machine attaches or is swapped', async () => {
  await act(() => render({}));
  expect(container.textContent).toContain('Inspector overview for workspace');
  // The cloud answers Inspector reads; the attached cache only routes tools, so the overview request is unchanged.
  await act(() => render({ possessedBy: 'sandbox-a' }));
  expect(container.textContent).not.toContain('Loading Inspector authority state');
  expect(container.textContent).toContain('Inspector overview for workspace');
  await act(() => render({ possessedBy: 'sandbox-b' }));
  expect(container.textContent).toContain('Inspector overview for workspace');
});

it('opens while its overview is still loading and shows it once it arrives', async () => {
  const key = `overview ${JSON.stringify({ spaceId: 'workspace', expectedGeneration: 0 })}`;
  queries.set(key, { state: 'pending', fetch: 'idle', refetch: async () => {} });
  await act(() => render({}));
  expect(container.textContent).toContain('Loading Inspector authority state');
  queries.set(key, { state: 'success', value: overview(1), fetch: 'idle', refetch: async () => {} });
  await act(() => render({}));
  expect(container.textContent).toContain('Inspector overview for workspace');
});

it('keeps the loaded environment when the workspace generation changes, since environment.get does not depend on it', async () => {
  queries.set(`overview ${JSON.stringify({ spaceId: 'workspace', expectedGeneration: 1 })}`, { state: 'success', value: overview(2), fetch: 'idle', refetch: async () => {} });
  queries.set('environment', { state: 'success', value: environment, fetch: 'idle', refetch: async () => {} });
  await act(() => render({}));
  expect(container.textContent).toContain('Environment ready');
  await act(() => render({ generation: 1 }));
  expect(container.textContent).not.toContain('Loading environment');
  expect(container.textContent).toContain('Environment ready');
});

it('coalesces cursor refreshes instead of restarting Inspector reads that are still in flight', async () => {
  const read = Promise.withResolvers<void>();
  // A result-rpc refetch aborts the in-flight read of a loaded query and starts over.
  const refetch = vi.fn(() => read.promise);
  queries.set(`overview ${JSON.stringify({ spaceId: 'workspace', expectedGeneration: 0 })}`, { state: 'success', value: overview(1), fetch: 'idle', refetch });
  await act(() => render({ refreshToken: 1 }));
  expect(refetch).not.toHaveBeenCalled();
  for (const refreshToken of [2, 3, 4]) await act(() => render({ refreshToken }));
  expect(refetch).toHaveBeenCalledTimes(1);
  await act(async () => { read.resolve(); });
  // One follow-up read covers every cursor that arrived while the first was in flight.
  expect(refetch).toHaveBeenCalledTimes(2);
});

it('loads cloud session usage without a cache and retains it when a cache is attached', async () => {
  const totals = { requests: 2, input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, reasoningTokens: 0, costUsd: 0.75 };
  const control = SessionControlSchema.parse({ sessionId: 'main', role: null, roleLabel: null, roles: [], provider: null, models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0.75, todos: [], queue: { steering: [], followUp: [] }, historyAnchorId: null, history: [], goal: null, pendingAsk: null });
  runtimeSession.mockResolvedValue({ status: 'ok', value: { control, usage: { sessionId: 'main', totals, totalsDeep: totals, childSessions: 0, byModel: [], byRole: [], byAgent: [], byCompletion: [], warnings: [] } } });
  await act(() => render({}));
  await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'Load usage')!.click(); });
  expect(container.textContent).toContain('Session cost: 0.75');
  await act(() => render({ possessedBy: 'sandbox-a' }));
  expect(container.textContent).toContain('Session cost: 0.75');
});

it('reviews as the principal the account settings say this browser acts as, once they say it, and sends it with a guide read', async () => {
  await act(() => root.render(<Toasts><RuntimeInspector context={runtimeContext({})} /></Toasts>));
  expect(container.textContent).toContain('Reading your settings');
  viewer.current = { principalId: 'principal-member', accountRole: 'member', owner: { principalId: 'principal-owner', name: 'Avery Quill' }, team: null };
  await act(() => root.render(<Toasts><RuntimeInspector context={runtimeContext({})} /></Toasts>));
  expect(container.textContent).toContain('Reviewing as principal-member');
  markSectionRead.mockResolvedValue({ status: 'ok', value: null });
  await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'Mark read')!.click(); });
  expect(markSectionRead).toHaveBeenCalledWith({ expectedGeneration: 0, input: { projectId: 'project', spaceId: 'workspace', sectionId: 'section', revision: 1, headCommit: 'a'.repeat(40), reviewerId: 'principal-member' } });
});

const trace: SyncedTraceRecord = {
  id: 'commit-e3a91c2', projectId: 'project', spaceId: 'workspace', schemaVersion: 1, sourceCli: 'claude-code', model: null, authorId: 'theo', authorLabel: 'Theo · claude-code',
  authProof: 'Commit author email is theirs', anchor: { kind: 'commit', sha: 'e3a91c2'.padEnd(40, '0'), message: 'Keep the order id' }, turns: [{ id: 't1', prompt: 'Keep the order id across retries', assistant: 'Done, with a test.', tools: [] }],
  scrubReceipt: { scrubbedCount: 0, droppedFileReads: 0, droppedSensitivePaths: 0, droppedSensitiveCommands: 0, truncatedOutputs: 0, failedLinesDropped: 0, categories: [] }, agentTrace: [], journalEntryId: 'trace-commit-e3a91c2', createdAt: '2026-12-24T01:00:00.000Z',
};
const openFromChat = (refreshToken: number, generation = 0) => {
  const context = { ...runtimeContext({ refreshToken, generation }), outsideTranscript: { traceId: trace.id, serial: 1 } };
  root.render(<Toasts><LiveInspector projectId="project" spaceId="workspace" generation={generation} reviewerId="principal" sessionId="main" scope={context.scope} workspaces={[]} onSelectWorkspace={() => {}} refreshToken={refreshToken} onClose={() => {}} runtimeAvailable runtimeContext={context} /></Toasts>);
};

it('opens the synced transcript a chat row asked for as it opens, reads that one alone, and not again as the agent works', async () => {
  const refetch = vi.fn(async () => {});
  queries.set(`trace ${JSON.stringify({ projectId: 'project', workspaceId: 'workspace', trace: trace.id })}`, { state: 'success', value: trace, fetch: 'idle', refetch });
  // The Inspector was closed: the request is there from its first render.
  await act(() => openFromChat(1));
  expect(container.querySelector(`[data-synced-trace-viewer="${trace.id}"]`)?.textContent).toContain('Done, with a test.');
  for (const refreshToken of [2, 3]) await act(() => openFromChat(refreshToken));
  expect(refetch).not.toHaveBeenCalled();
  expect(asked.filter(({ procedure, enabled }) => enabled && procedure.startsWith('trace')).every(({ procedure }) => procedure === 'trace')).toBe(true);
  // Another generation's Inspector starts without it.
  queries.set(`overview ${JSON.stringify({ spaceId: 'workspace', expectedGeneration: 1 })}`, { state: 'success', value: overview(2), fetch: 'idle', refetch: async () => {} });
  await act(() => openFromChat(3, 1));
  expect(container.querySelector('[data-synced-trace-viewer]')).toBeNull();
});
