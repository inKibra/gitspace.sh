// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RuntimeMachineIdSchema, RuntimeSnapshotSchema, type RuntimeKeptFiles, type RuntimeOnlyHereFiles, type RuntimeOutOfStep, type RuntimeSnapshot, type RuntimeWaitingFiles } from '@gitspace/protocol-runtime';
import { RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime/workspace-controls';
import { browserOriginHash, emptyLifecycleState, executionHash, projectEnvironmentState, type LifecycleState } from '@gitspace/protocol-environment';
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import type { WorkspaceEnvironmentView } from '@gitspace/protocol/rpc-contract';
import { Toasts } from '../toasts.js';
import { MachineRefusalsContext, type MachineRefusals } from '../machine-refusals.js';
import { workspaceStatuses } from '../workspace-statuses.js';
import { LiveEnvironment } from './LiveEnvironment.js';

const rpc = vi.hoisted(() => ({
  sync: vi.fn(), approve: vi.fn(), revokeApproval: vi.fn(), runChecks: vi.fn(), runPhase: vi.fn(), putValue: vi.fn(),
  setProfile: vi.fn(), cancelRun: vi.fn(), runLog: vi.fn(), cache: vi.fn(), detach: vi.fn(), createTerminal: vi.fn(),
}));
const reads = vi.hoisted(() => new Map<string, unknown>());
const fleet = vi.hoisted(() => ({ machines: [] as { id: string; label: string; state: string; kind: string }[] }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: {
    environment: { get: 'environment', serviceTokens: 'serviceTokens', approve: rpc.approve, revokeApproval: rpc.revokeApproval, runChecks: rpc.runChecks, runPhase: rpc.runPhase, putValue: rpc.putValue, setProfile: rpc.setProfile, cancelRun: rpc.cancelRun, runLog: rpc.runLog },
    runtime: { snapshot: 'snapshot', sync: rpc.sync, attachment: { cache: { request: rpc.cache }, detach: rpc.detach } },
    terminals: { create: rpc.createTerminal },
  },
}));
vi.mock('result-rpc/react', () => ({
  useResultQuery: (procedure: string) => reads.has(procedure) ? { state: 'success', value: reads.get(procedure), fetch: 'idle', refetch: async () => {} } : { state: 'pending', fetch: 'idle', refetch: async () => {} },
}));
/** The live lifecycle state the workspace's synchronization delivers; undefined until it delivers one. */
const live = vi.hoisted((): { state: unknown } => ({ state: undefined }));
vi.mock('../SynchronizationProvider.js', () => ({
  useAccountMachines: () => ({ state: 'success', value: fleet.machines, refetch: async () => {} }),
  useEnvironmentSynchronization: () => ({ value: live.state }),
  useViewer: () => ({ principalId: 'p-maya', accountRole: 'member', owner: { principalId: 'p-owner', name: 'Owner' } }),
}));

const stamp = '2026-10-14T09:00:00.000Z';
const commit = 'a'.repeat(40);
const prepare = { content: '#!/bin/sh\npnpm install\n', fileName: '10-dependencies.sh' };
const login = { content: '#!/bin/sh\nread -r MFA\naws sts get-session-token\n', fileName: '30-aws-login.sh' };
const prepareHash = await executionHash({ kind: 'script', command: prepare.content });
const loginHash = await executionHash({ kind: 'script', command: login.content });
const nodeHash = await executionHash({ kind: 'check', command: 'node --version' });

function environment(): WorkspaceEnvironmentView {
  const lifecycle = emptyLifecycleState('project', 'workspace');
  return {
    spaceId: 'workspace', projectId: 'project',
    bundleJson: JSON.stringify({ version: 1, defaultProfile: 'base', profiles: { base: { checks: ['node'], secrets: ['NPM_TOKEN'], values: ['ADMIN_EMAILS'] } }, checks: { node: { kind: 'command', label: 'Node 24', command: 'node --version' } }, values: { ADMIN_EMAILS: {} }, browser: { origins: [] } }),
    selectedProfile: 'base', effective: { name: 'base', checks: ['node'], secrets: ['NPM_TOKEN'], values: ['ADMIN_EMAILS'], notes: [] },
    configuredSecrets: ['NPM_TOKEN'], secretMetadata: [{ projectId: 'project', name: 'NPM_TOKEN', revision: 1, updatedAt: stamp, updatedBy: 'device', source: 'project' }],
    askedSecrets: [{ name: 'FIGMA_TOKEN', description: 'Your Figma personal access token', filled: true }, { name: 'SENTRY_AUTH_TOKEN', description: 'Your Sentry auth token', filled: false }],
    shells: [{ id: 'shell-rina', principalId: 'p-rina', person: 'Rina Vale', name: 'NPM_TOKEN', scope: 'project', openedAt: stamp, expiresAt: new Date(Date.now() + 12 * 60_000).toISOString(), script: null, notHere: null, off: null }],
    shellOffers: [{ name: 'NPM_TOKEN', scope: 'project', minutes: 15 }],
    values: { global: {}, project: { ADMIN_EMAILS: 'ops@example.com' }, workspace: {}, effective: { ADMIN_EMAILS: 'ops@example.com' } },
    executions: [
      { id: 'node', kind: 'check', label: 'Node 24', command: 'node --version', hash: nodeHash, content: 'node --version', approval: 'project', phase: null, fileName: null },
      { id: `machine/prepare:${login.fileName}`, kind: 'script', label: login.fileName, command: login.fileName, hash: loginHash, content: login.content, approval: 'project', phase: 'machine/prepare', fileName: login.fileName, interactive: true },
      { id: `workspace/materialize:${prepare.fileName}`, kind: 'script', label: prepare.fileName, command: prepare.fileName, hash: prepareHash, content: prepare.content, approval: null, phase: 'workspace/materialize', fileName: prepare.fileName, interactive: false },
    ],
    runs: [],
    lifecycle: { ...lifecycle, bundleJson: '{}', approvals: [{ scope: 'project', executionHash: nodeHash, approvedBy: 'device', approvedAt: stamp }, { scope: 'project', executionHash: loginHash, approvedBy: 'device', approvedAt: stamp }] },
    browserOriginsRevision: null, lifecycleRetired: false,
    browserSites: [],
  };
}
/** The view with `lifecycle` and the working copy's browser origins, its sites as the server reports them; `revision`:
 * the project's current saved Environment revision. */
function withSites(view: WorkspaceEnvironmentView, lifecycle: LifecycleState, workingCopy: string[], revision: number | null = null): WorkspaceEnvironmentView {
  const bundleJson = JSON.stringify({ ...JSON.parse(view.bundleJson), browser: { origins: workingCopy } });
  return { ...view, bundleJson, lifecycle, browserOriginsRevision: revision, browserSites: projectEnvironmentState({ ...lifecycle, bundleJson }, revision, false).browserSites };
}

type MachineFixture = { id: string; online?: boolean; ready?: boolean; platform?: string; unsent?: number | null; outOfStep?: RuntimeOutOfStep; kept?: RuntimeKeptFiles; waiting?: RuntimeWaitingFiles; onlyHere?: RuntimeOnlyHereFiles };
function snapshot(machines: MachineFixture[], conflicts: string[] = []): RuntimeSnapshot {
  return RuntimeSnapshotSchema.parse({
    version: 1, projectId: 'project', workspaceId: 'workspace', cursor: 1, conversations: [], tasks: [], questions: [],
    attachments: machines.map(machine => ({ projectId: 'project', workspaceId: 'workspace', attachmentId: `attachment-${machine.id}`, machineId: machine.id, generation: 2, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: stamp, cache: { state: 'live', platform: machine.platform ?? 'linux', lastSyncAt: stamp, setup: [] } })),
    documents: {
      'gitspace.code': { checkpointRef: 'refs/gitspace/checkpoint', headCommit: commit, branch: 'main', indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: commit, worktreeTree: commit, trackedWorktreeTree: commit },
      'gitspace.status': {
        summary: emptyWorkspaceStatus, cloud: { version: commit, conflicts },
        machines: machines.map(machine => ({ machineId: machine.id, attachmentId: `attachment-${machine.id}`, generation: 2, online: machine.online ?? true, ready: machine.ready ?? true, setup: [], sync: { lastSyncAt: stamp, unsent: machine.unsent === undefined ? 2 : machine.unsent, unapplied: false, problem: machine.outOfStep?.message ?? null, outOfStep: machine.outOfStep ?? null, conflicts }, kept: machine.kept ?? null, waiting: machine.waiting ?? null, onlyHere: machine.onlyHere ?? null })),
      },
    },
  });
}

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;
const openTerminal = vi.fn();
const render = (runtime: RuntimeSnapshot, onAskAgent?: (text: string) => Promise<void>) => act(() => root.render(<Toasts><LiveEnvironment projectId="project" projectName="Bakery" workspaceName="Work" spaceId="workspace" workspace onOpenAgent={() => {}} onAskAgent={onAskAgent} runtimeContext={{ snapshot: runtime, onOpenTerminal: openTerminal }} /></Toasts>));
const buttons = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].filter(button => button.textContent === text);
const click = async (text: string, scope: ParentNode = document) => {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text);
  expect(button, text).toBeDefined();
  await act(async () => { button!.click(); });
};
const chooseMenuItem = async (trigger: string, label: string) => {
  await act(async () => { document.querySelector<HTMLButtonElement>(`button[aria-label="${trigger}"]`)!.click(); });
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(candidate => candidate.textContent?.includes(label));
  expect(item, label).toBeDefined();
  await act(async () => { item!.click(); });
};
const machineCard = (name: string) => document.querySelector(`[aria-label="Machine ${name}"]`)!;
const step = (name: string) => document.querySelector(`[aria-label="Setup step ${name}"]`)!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  for (const mock of Object.values(rpc)) mock.mockReset().mockResolvedValue({ status: 'ok', value: {} });
  openTerminal.mockReset();
  reads.clear();
  live.state = undefined;
  reads.set('environment', environment());
  fleet.machines = [{ id: 'lab', label: 'Lab', state: 'online', kind: 'physical' }, { id: 'sandbox', label: 'Sandbox', state: 'sleeping', kind: 'sandbox' }, { id: 'mbp', label: 'MacBook Pro', state: 'offline', kind: 'physical' }];
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

it('shows one status per machine from the status document, and No machine when none is attached', async () => {
  await render(snapshot([{ id: 'lab' }, { id: 'sandbox', online: false, ready: false }, { id: 'mbp', online: false, ready: false, platform: 'darwin' }]));
  expect(machineCard('Lab').querySelector('[role="status"]')?.textContent).toBe('Linux · online');
  expect(machineCard('Sandbox').querySelector('[role="status"]')?.textContent).toBe('Paused');
  expect(machineCard('MacBook Pro').querySelector('[role="status"]')?.textContent).toBe('Offline');
  await render(snapshot([{ id: 'lab', ready: false, platform: 'darwin' }]));
  expect(machineCard('Lab').querySelector('[role="status"]')?.textContent).toBe('macOS · starting');
  await render(snapshot([]));
  expect(document.querySelector('[aria-label="Machines"]')?.textContent).toContain('No machine');
  expect(document.querySelector('[aria-label="Overview"] [role="status"]')?.textContent).toContain('No machine');
});

it('says a ready machine is out of step instead of online, since when, why and what to do, and where it keeps its own files', async () => {
  const since = '2026-11-15T10:02:00.000Z';
  await render(snapshot([
    { id: 'lab', outOfStep: { since, direction: 'sending', message: 'Git LFS write-tree: menu.txt: unmerged' } },
    { id: 'mbp', kept: { files: [{ path: 'settings.env', kept: 'settings.env.gitspace-kept-1' }], more: 2 } },
  ]));
  expect(machineCard('Lab').querySelector('[role="status"]')?.textContent).toBe('Linux · out of step');
  const notice = machineCard('Lab').querySelector('[aria-label="Lab is out of step"]')?.textContent;
  expect(notice).toContain('Lab is out of step: changes made there do not reach the workspace.');
  expect(notice).toContain(`Since ${new Date(since).toLocaleString()}. A merge there is not finished.`);
  expect(notice).toContain('Finish or abort the merge on that machine.');
  expect(notice).toContain('Git LFS write-tree: menu.txt: unmerged');
  expect(machineCard('Lab').textContent).not.toContain('Sync problem');
  expect(document.querySelector('[aria-label="Overview"] [role="status"]')?.textContent).toContain('2 of 2 machines ready · 1 out of step');
  expect(machineCard('Lab').querySelector('[aria-label="Kept files"]')).toBeNull();
  const kept = machineCard('MacBook Pro').querySelector('[aria-label="Kept files"]')?.textContent;
  expect(kept).toContain('settings.env → settings.env.gitspace-kept-1');
  expect(kept).toContain('and 2 more');
  expect(machineCard('MacBook Pro').querySelector('[role="status"]')?.textContent).toBe('Linux · online');
});

it('names the files a machine has not sent because the workspace stopped ignoring them, and what sends them', async () => {
  await render(snapshot([{ id: 'lab' }, { id: 'mbp', waiting: { files: [{ path: 'settings.env', named: true }, { path: 'cache/', named: false }], more: 1 } }]));
  expect(machineCard('Lab').querySelector('[aria-label="Waiting files"]')).toBeNull();
  const waiting = machineCard('MacBook Pro').querySelector('[aria-label="Waiting files"]');
  expect(waiting?.textContent).toContain('MacBook Pro has not sent files it was ignoring until someone else changed .gitignore. To send one, run git add -f on it on MacBook Pro; to keep it there, ignore it again.');
  expect([...waiting?.querySelectorAll('li') ?? []].map(item => item.textContent)).toEqual(['settings.env · .gitignore names it, so git add -A on MacBook Pro sends it too', 'cache/']);
  expect(waiting?.textContent).toContain('and 1 more');
});

it('names the large files that are only on a machine, on its card, also while it is offline', async () => {
  await render(snapshot([{ id: 'lab', unsent: 0, onlyHere: { files: ['art/sign.psd'], more: 0 } }, { id: 'mbp', online: false, ready: false, onlyHere: { files: ['film/a.psd', 'film/b.psd'], more: 1 } }, { id: 'sandbox' }]));
  const said = (name: string) => machineCard(name).querySelector('[aria-label="Files only here"]');
  expect(machineCard('Lab').textContent).toContain('0 unsent changes');
  expect(said('Lab')?.textContent).toBe('1 large file is only on Lab until it is committed. Everybody else has there what was last committed, or nothing.art/sign.psd');
  expect(said('MacBook Pro')?.textContent).toBe('3 large files are only on MacBook Pro until they are committed. Everybody else has there what was last committed, or nothing.film/a.psdfilm/b.psdand 1 more');
  expect(said('Sandbox')).toBeNull();
});

it('says what a large file that is only on a machine waits for', async () => {
  const files = ['art/sign.psd'];
  await render(snapshot([{ id: 'lab', onlyHere: { files, more: 0, waits: 'sending' } }, { id: 'mbp', onlyHere: { files, more: 0, waits: 'full' } }, { id: 'sandbox', onlyHere: { files, more: 0, waits: 'diverged' } }]));
  const said = (name: string) => machineCard(name).querySelector('[aria-label="Files only here"]')?.textContent;
  expect(said('Lab')).toContain('only on Lab until it is sent, which happens by itself.');
  expect(said('MacBook Pro')).toContain('until it is committed. The project has no more room for large files nobody committed.');
  expect(said('Sandbox')).toContain('Somebody else changed the same file meanwhile, so one state has to be chosen and committed.');
});

it('says where the large files are that stayed on a computer the workspace has left, until it is used there again', async () => {
  const now = snapshot([{ id: 'lab' }]), [lab] = now.attachments;
  if (!lab) throw new Error('Lab is not attached');
  const left = (machineId: string, generation: number, state: 'detached' | 'ready', files: string[]) => ({ ...lab, attachmentId: `${machineId}-${generation}`, machineId: RuntimeMachineIdSchema.parse(machineId), generation, state, cache: { state: 'live' as const, platform: 'darwin', lastSyncAt: stamp, setup: [], unsent: 0, syncProblem: null, onlyHere: { files, more: 0, folder: '~/gitspace/spaces/bakery/work' } } });
  const said = () => document.querySelector('[aria-label="Files on other computers"]')?.textContent ?? null;
  await render({ ...now, attachments: [left('mbp', 0, 'detached', ['old.psd']), left('mbp', 1, 'detached', ['art/sign.psd']), lab] });
  expect(said()).toBe('art/sign.psd is in no commit and stays on MacBook Pro, in ~/gitspace/spaces/bakery/work.');
  await render({ ...now, attachments: [left('mbp', 1, 'detached', ['art/sign.psd']), left('mbp', 3, 'ready', ['art/sign.psd']), lab] });
  expect(said()).toBeNull();
});

it('lists the named setup steps with approvals and interactive scripts', async () => {
  rpc.runPhase.mockResolvedValue({ status: 'ok', value: { machineId: 'lab', terminalName: 'lifecycle-1' } });
  await render(snapshot([{ id: 'lab' }]));
  for (const name of ['Prepare machine', 'Prepare checkout', 'Checks', 'Agent setup']) expect(step(name), name).not.toBeNull();
  // An unapproved script needs approval; approving reviews its exact content first, and approves it for the project.
  expect(step('Prepare checkout').textContent).toContain('Needs approval');
  await click('Review & approve', step('Prepare checkout'));
  expect(document.body.textContent).toContain('pnpm install');
  await click('Approve for the project');
  expect(rpc.approve).toHaveBeenCalledWith({ spaceId: 'workspace', scope: 'project', executionHash: prepareHash });
  // Only this workspace is the explicit second choice.
  rpc.approve.mockClear();
  await click('Review & approve', step('Prepare checkout'));
  await click('Only this workspace');
  expect(rpc.approve.mock.calls).toEqual([[{ spaceId: 'workspace', scope: 'workspace', executionHash: prepareHash }]]);
  // An approved interactive script runs only in a terminal on the machine, which then opens.
  const loginRow = step('Prepare machine').querySelector(`[aria-label="Script ${login.fileName}"]`)!;
  expect(loginRow.textContent).toContain('Interactive');
  expect(loginRow.textContent).not.toContain('Needs approval');
  await click('Run in terminal', loginRow);
  expect(rpc.runPhase).toHaveBeenCalledWith({ spaceId: 'workspace', machineId: 'lab', runId: expect.any(String), phase: 'machine/prepare', rerun: true, interactive: true });
  expect(openTerminal).toHaveBeenCalledWith('lab', 'lifecycle-1');
  await click('Revoke', loginRow);
  expect(rpc.revokeApproval).toHaveBeenCalledWith({ spaceId: 'workspace', scope: 'project', executionHash: loginHash });
  await click('Run checks', step('Checks'));
  expect(rpc.runChecks).toHaveBeenCalledWith({ spaceId: 'workspace', machineId: 'lab', runId: expect.any(String) });
});

it('shows only the steps machine profiles supply, with no Run for the repository\'s phases, once the project retired its lifecycle', async () => {
  const view = environment();
  const destroy = { id: 'cloud/destroy:90-destroy.sh', kind: 'script' as const, label: '90-destroy.sh', command: '90-destroy.sh', hash: loginHash, content: login.content, approval: 'project' as const, phase: 'cloud/destroy' as const, fileName: '90-destroy.sh', interactive: false };
  reads.set('environment', { ...view, executions: [...view.executions, destroy], lifecycleRetired: true });
  await render(snapshot([{ id: 'lab' }]));
  expect(step('Prepare machine')).not.toBeNull();
  expect(step('Checks')).not.toBeNull();
  expect(step('Prepare checkout')).toBeNull();
  expect(buttons('Retire…')).toEqual([]);
  expect(document.body.textContent).not.toContain(prepare.fileName);
  // The same workspace before retirement shows the repository's phases and their actions.
  await act(() => root.unmount());
  root = createRoot(container);
  reads.set('environment', { ...view, executions: [...view.executions, destroy] });
  await render(snapshot([{ id: 'lab' }]));
  expect(step('Prepare checkout')).not.toBeNull();
  expect(buttons('Retire…')).toHaveLength(1);
});

it('asks for approval of the routes services.json opens to signed callers, and revokes it', async () => {
  const content = JSON.stringify([{ service: 'api', port: 'http', routes: [{ method: 'POST', path: '/webhooks/*' }] }], null, 2);
  const hash = await executionHash({ kind: 'ingress', command: content });
  const ingress = { id: 'ingress', kind: 'ingress' as const, label: 'Signed callers', command: '.gitspace/services.json', hash, content, phase: null, fileName: null };
  const unapproved = environment();
  reads.set('environment', { ...unapproved, executions: [...unapproved.executions, { ...ingress, approval: null }] });
  await render(snapshot([{ id: 'lab' }]));
  expect(document.querySelector('[aria-label="Overview"] [role="status"]')?.textContent).toContain('2 need approval');
  expect(step('Signed callers').textContent).toContain('Needs approval');
  await click('Review & approve', step('Signed callers'));
  expect(document.body.textContent).toContain('/webhooks/*');
  await click('Approve for the project');
  expect(rpc.approve).toHaveBeenCalledWith({ spaceId: 'workspace', scope: 'project', executionHash: hash });
  const approved = environment();
  reads.set('environment', { ...approved, executions: [...approved.executions, { ...ingress, approval: 'workspace' }], lifecycle: { ...approved.lifecycle, approvals: [...approved.lifecycle.approvals, { scope: 'workspace', executionHash: hash, approvedBy: 'device', approvedAt: stamp }] } });
  await render(snapshot([{ id: 'lab' }]));
  expect(step('Signed callers').textContent).not.toContain('Needs approval');
  await click('Revoke', step('Signed callers'));
  expect(rpc.revokeApproval).toHaveBeenCalledWith({ spaceId: 'workspace', scope: 'workspace', executionHash: hash });
});

it('shows a Service tokens panel for each service whose approved ingress has a route that admits tokens', async () => {
  const content = JSON.stringify([
    { service: 'api', port: 'http', routes: [{ method: 'GET', path: '/v1/*', tokens: true }] },
    { service: 'hooks', port: 'http', routes: [{ method: 'POST', path: '/webhooks/*' }] },
  ], null, 2);
  const hash = await executionHash({ kind: 'ingress', command: content });
  const ingress = { id: 'ingress', kind: 'ingress' as const, label: 'Signed callers', command: '.gitspace/services.json', hash, content, phase: null, fileName: null };
  const base = environment();
  reads.set('environment', { ...base, executions: [...base.executions, { ...ingress, approval: null }] });
  await render(snapshot([{ id: 'lab' }]));
  expect(document.querySelector('[aria-label^="Setup step Service tokens"]')).toBeNull();
  reads.set('environment', { ...base, executions: [...base.executions, { ...ingress, approval: 'workspace' }] });
  await render(snapshot([{ id: 'lab' }]));
  expect([...document.querySelectorAll('[aria-label^="Setup step Service tokens"]')].map(panel => panel.getAttribute('aria-label'))).toEqual(['Setup step Service tokens api']);
});

it('approves a committed browser site for the project at the chosen level, shows a working-copy-only site as uncommitted, and changes the level of every approval of a site', async () => {
  const hash = await browserOriginHash('bank.example');
  const unapproved = environment();
  // staging.example is only in the working copy's bundle.
  reads.set('environment', withSites(unapproved, { ...unapproved.lifecycle, browserOrigins: [{ pattern: 'bank.example', hash }] }, ['bank.example', 'staging.example']));
  await render(snapshot([{ id: 'lab' }]));
  const staging = step('Browser access').querySelector('[aria-label="Site staging.example"]')!;
  expect(staging.textContent).toContain('In your working copy, not committed — commit to approve');
  expect(staging.querySelector('button')).toBeNull();
  expect(document.querySelector('[aria-label="Overview"] [role="status"]')?.textContent).toContain('2 need approval');
  await click('Review & approve', step('Browser access'));
  expect([...document.querySelectorAll('[role="dialog"] button')].map(button => button.textContent).filter(text => text?.startsWith('Approve') || text?.startsWith('Only'))).toEqual(['Only this workspace', 'Approve for the project']);
  const level = document.querySelector<HTMLSelectElement>('[role="dialog"] select[aria-label="Site level"]')!;
  await act(async () => { level.value = 'read'; level.dispatchEvent(new Event('change', { bubbles: true })); });
  await click('Approve for the project');
  expect(rpc.approve).toHaveBeenCalledWith({ spaceId: 'workspace', scope: 'project', executionHash: hash, level: 'read' });
  const approved = environment();
  // Approvals stored before the levels were renamed: steps (now interact) and scripts (now full).
  reads.set('environment', withSites(approved, { ...approved.lifecycle, browserOrigins: [{ pattern: 'bank.example', hash }], approvals: [...approved.lifecycle.approvals, { scope: 'project', executionHash: hash, approvedBy: 'device', approvedAt: stamp, level: 'steps' }, { scope: 'workspace', executionHash: hash, approvedBy: 'device', approvedAt: stamp, level: 'scripts' }] }, ['bank.example']));
  await render(snapshot([{ id: 'lab' }]));
  const selected = step('Browser access').querySelector<HTMLSelectElement>('select[aria-label="Level for bank.example"]')!;
  expect([...selected.options].map(option => option.value)).toEqual(['read', 'interact', 'full']);
  expect(selected.value).toBe('interact');
  rpc.approve.mockClear();
  await act(async () => { selected.value = 'full'; selected.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(rpc.approve.mock.calls).toEqual([[{ spaceId: 'workspace', scope: 'project', executionHash: hash, level: 'full' }], [{ spaceId: 'workspace', scope: 'workspace', executionHash: hash, level: 'full' }]]);
  await click('Revoke', step('Browser access'));
  expect(rpc.revokeApproval).toHaveBeenCalledWith({ spaceId: 'workspace', scope: 'project', executionHash: hash });
});

it('shows no working-copy site in a project whose saved Environment revision declares the sites, as read or as synchronized', async () => {
  const hash = await browserOriginHash('bank.example');
  const view = environment();
  const lifecycle = { ...view.lifecycle, browserOrigins: [{ pattern: 'bank.example', hash }] };
  reads.set('environment', withSites(view, lifecycle, ['bank.example', 'staging.example'], 4));
  await render(snapshot([{ id: 'lab' }]));
  expect(step('Browser access').querySelector('[aria-label="Site bank.example"]')?.textContent).toContain('Needs approval');
  expect(step('Browser access').querySelector('[aria-label="Site staging.example"]')).toBeNull();
  live.state = { ...lifecycle, bundleJson: JSON.stringify({ version: 1, profiles: { base: {} }, browser: { origins: ['bank.example', 'staging.example'] } }) };
  await render(snapshot([{ id: 'lab' }]));
  expect(step('Browser access').querySelector('[aria-label="Site bank.example"]')).not.toBeNull();
  expect(step('Browser access').querySelector('[aria-label="Site staging.example"]')).toBeNull();
});

it('lists secrets and values by name and never renders a value', async () => {
  await render(snapshot([{ id: 'lab' }]));
  const values = document.querySelector('[aria-label="Values"]')!;
  expect(values.querySelector('[aria-label="Secret NPM_TOKEN"]')?.textContent?.replaceAll('NPM_TOKENproject secret', '')).toBe('');
  expect(values.querySelector('[aria-label="Value ADMIN_EMAILS"]')?.textContent).toContain('project');
  expect(values.textContent).not.toContain('ops@example.com');
  await click('Edit', values);
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input')!;
    expect(input.value).toBe('ops@example.com');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'team@example.com');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Save');
  expect(rpc.putValue).toHaveBeenCalledWith({ spaceId: 'workspace', scope: 'workspace', name: 'ADMIN_EMAILS', value: 'team@example.com' });
});

it('shows what the project asks the viewer for, set by them or not, and their own value as theirs', async () => {
  const view = environment();
  reads.set('environment', { ...view, secretMetadata: view.secretMetadata.map(secret => ({ ...secret, source: 'personal' as const, updatedBy: 'maya' })) });
  await render(snapshot([{ id: 'lab' }]));
  expect(document.querySelector('[aria-label="Secret NPM_TOKEN"]')?.textContent?.replaceAll('NPM_TOKENyour value', '')).toBe('');
  const asked = document.querySelector('[aria-label="Asked of you"]')!;
  for (const [name, state, description] of [['FIGMA_TOKEN', 'set by you', 'Your Figma personal access token'], ['SENTRY_AUTH_TOKEN', 'not set', 'Your Sentry auth token']]) {
    const card = asked.querySelector(`[aria-label="Asked ${name}"]`)?.textContent ?? '';
    expect(card).toContain(`${name}${state}`);
    expect(card).toContain(description);
  }
});

it('lists what is unlocked here with its end, why it is not here or off now, End now only on the viewer\'s own, and offers times within the rule', async () => {
  const view = environment(), [rina] = view.shells;
  if (!rina) throw new Error('The fixture has nothing unlocked');
  const mine = { ...rina, principalId: 'p-maya', person: 'Maya' }, evening = new Date(Date.now() + 240 * 60_000).toISOString();
  reads.set('environment', { ...view, shells: [rina, { ...mine, id: 'shell-maya', off: 'Sam answered' }, { ...mine, id: 'shell-own', name: 'DEPLOY_TOKEN', scope: 'personal', expiresAt: evening, notHere: 'DEPLOY_TOKEN is Maya’s own, so it never goes to Theo’s computer' },
    { ...mine, id: 'shell-aws', name: 'AWS', scope: 'script', script: 'aws-login', expiresAt: evening }, { ...mine, id: 'shell-over', name: 'SITE_TOKEN', expiresAt: new Date(Date.now() - 1_000).toISOString() }],
    shellOffers: [{ name: 'NPM_TOKEN', scope: 'project', minutes: 15 }, { name: 'SITE_TOKEN', scope: 'project', minutes: 90 }] });
  await render(snapshot([{ id: 'lab' }]));
  const shells = document.querySelector('[aria-label="Unlocked secrets"]')!;
  const cards = [...shells.querySelectorAll('[aria-label^="Unlocked "]')].map(card => card.textContent ?? '');
  const at = (expiresAt: string) => `until ${new Date(expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`, until = `${at(rina.expiresAt)} · 12 min left`;
  expect(cards).toEqual([
    `NPM_TOKEN${until}Rina Vale · project secret · only their turns`,
    `NPM_TOKENRenewEnd now${until}Yours · project secret · only your turnsOff in the turn running now: Sam answered. Your next message has it again.`,
    `DEPLOY_TOKENEnd now${at(evening)}Yours · own value · only your turnsNot here: DEPLOY_TOKEN is Maya’s own, so it never goes to Theo’s computer.`,
    `AWSEnd now${at(evening)}Yours · login from a script · only your turns`,
  ].map(text => expect.stringMatching(new RegExp(`${text.replace(/[.]/gu, '\\.')}$`, 'u'))));
  await act(async () => { [...shells.querySelectorAll('button')].find(button => button.textContent?.includes('Unlock…'))!.click(); });
  // What the viewer has unlocked already is not offered again.
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('SITE_TOKEN · up to 1 h 30 min');
  expect(dialog.textContent).not.toContain('NPM_TOKEN');
  expect([...dialog.querySelectorAll('[role="radio"]')].flatMap(radio => radio.textContent || [])).toEqual(['15 min', '1 h', '1 h 30 min'].map(text => expect.stringMatching(new RegExp(`${text}$`, 'u'))));
});

it('renews an unlock with the passkey in place of what is left, and a login by asking the agent to run its script', async () => {
  const view = environment(), [rina] = view.shells;
  if (!rina) throw new Error('The fixture has nothing unlocked');
  const mine = { ...rina, principalId: 'p-maya', person: 'Maya' };
  // The rule lets her unlock the first again, not the second.
  reads.set('environment', { ...view, shells: [mine, { ...mine, id: 'shell-site', name: 'SITE_TOKEN' }, { ...mine, id: 'shell-aws', name: 'AWS', scope: 'script', script: 'aws-login' }, { ...rina, id: 'shell-hers', name: 'NPM_TOKEN' }] });
  const asked = vi.fn(async (_text: string) => {});
  await render(snapshot([{ id: 'lab' }]), asked);
  // A card's title holds an unseen copy of itself, which keeps its width.
  const renews = new Set([...document.querySelectorAll('[aria-label="Unlocked secrets"] button')].map(button => button.getAttribute('aria-label')).filter(label => label?.startsWith('Renew')));
  expect([...renews]).toEqual(['Renew NPM_TOKEN', 'Renew AWS']);
  await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Renew AWS"]')!.click(); });
  expect(asked.mock.calls).toEqual([['Run the approved script aws-login to renew AWS.']]);
  await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Renew NPM_TOKEN"]')!.click(); });
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('Renew NPM_TOKEN');
  expect(dialog.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
});

it('runs the sync line through the sync operations on that machine', async () => {
  rpc.sync.mockImplementation(async ({ args }: { args: { method: string } }) => ({ status: 'ok', value: args.method === 'diff'
    ? { method: 'diff', unsent: [{ status: 'M', path: 'src/app.ts' }], unsentTruncated: false, notOnMachine: [{ status: 'A', path: 'docs/new.md' }], notOnMachineTruncated: false }
    : args.method === 'now' ? { method: 'now', version: commit, conflicts: [] } : { method: 'resolve', resolved: 'src/a.ts', keep: 'machine', backup: 'refs/gitspace/backups/cloud/1', conflicts: [] } }));
  await render(snapshot([{ id: 'lab' }, { id: 'mbp', online: false, ready: false }], ['src/a.ts']));
  expect(machineCard('Lab').textContent).toContain('2 unsent changes');
  await click('Sync now', machineCard('Lab'));
  expect(rpc.sync).toHaveBeenLastCalledWith({ projectId: 'project', workspaceId: 'workspace', requestId: expect.any(String), args: { method: 'now', on: 'lab' } });
  await click('Show unsent changes', machineCard('Lab'));
  expect(rpc.sync).toHaveBeenLastCalledWith({ projectId: 'project', workspaceId: 'workspace', requestId: expect.any(String), args: { method: 'diff', on: 'lab' } });
  expect(document.querySelector('[aria-label="Unsent changes"]')?.textContent).toContain('M src/app.ts');
  expect(document.querySelector('[aria-label="Unsent changes"]')?.textContent).toContain('A docs/new.md');
  await click('Close');
  // An offline machine cannot send or list its changes.
  expect([...machineCard('MacBook Pro').querySelectorAll('button')].filter(button => ['Sync now', 'Show unsent changes'].includes(button.textContent ?? '')).every(button => button.disabled)).toBe(true);
  await click('Keep machine', document.querySelector('[aria-label="Sync conflicts"]')!);
  expect(rpc.sync).toHaveBeenLastCalledWith({ projectId: 'project', workspaceId: 'workspace', requestId: expect.any(String), args: { method: 'resolve', path: 'src/a.ts', keep: 'machine' } });
  expect(rpc.sync).toHaveBeenCalledTimes(3);
});

it('opens a terminal in the checkout and runs checks from the machine menu', async () => {
  rpc.createTerminal.mockResolvedValue({ status: 'ok', value: { name: 'shell-1' } });
  await render(snapshot([{ id: 'lab' }]));
  await chooseMenuItem('Lab actions', 'Open terminal');
  expect(rpc.createTerminal).toHaveBeenCalledWith({ spaceId: 'workspace', machineId: 'lab' });
  expect(openTerminal).toHaveBeenCalledWith('lab', 'shell-1');
  await chooseMenuItem('Lab actions', 'Run checks');
  expect(rpc.runChecks).toHaveBeenCalledWith({ spaceId: 'workspace', machineId: 'lab', runId: expect.any(String) });
});

it('runs setup only on the chosen machine and never substitutes another after it is detached', async () => {
  await render(snapshot([{ id: 'lab' }, { id: 'mbp' }]));
  expect(buttons('Run checks').some(button => !button.disabled)).toBe(false);
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Setup machine"]')!;
  await act(() => { select.value = 'mbp'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await click('Run checks', step('Checks'));
  expect(rpc.runChecks).toHaveBeenCalledWith({ spaceId: 'workspace', machineId: 'mbp', runId: expect.any(String) });
  await render(snapshot([{ id: 'lab' }, { id: 'sandbox' }]));
  expect(document.querySelector<HTMLSelectElement>('select[aria-label="Setup machine"]')!.value).toBe('');
  expect(buttons('Run checks').some(button => !button.disabled)).toBe(false);
});

it('requires explicit LFS consent before detaching a machine', async () => {
  const runtime = snapshot([{ id: 'lab', online: false, ready: false }]);
  runtime.documents['gitspace.code'] = { ...RuntimeGitCheckpointSchema.parse(runtime.documents['gitspace.code']), lfs: { objects: [], heldBack: [{ path: 'assets/local.psd', kind: 'modified' }] } };
  await render(runtime);
  await chooseMenuItem('Lab actions', 'Detach');
  expect(document.body.textContent).toContain('assets/local.psd');
  await click('Cancel');
  expect(rpc.detach).not.toHaveBeenCalled();
  await chooseMenuItem('Lab actions', 'Detach');
  await click('Continue without them');
  expect(rpc.detach).toHaveBeenCalledWith({ projectId: 'project', workspaceId: 'workspace', machineId: 'lab', attachmentId: 'attachment-lab', generation: 2 });
});

it('offers attaching, detaching and settling a conflict only to whoever may, saying why not, and syncing to everyone', async () => {
  workspaceStatuses.receive({ type: 'status', projectId: 'project', workspaceId: 'workspace', status: emptyWorkspaceStatus });
  const held = 'Theo holds Work: ask for the handle', minas = 'MacBook Pro is Mina’s own computer: it joins only workspaces Mina holds';
  const shown = (refusals: MachineRefusals) => act(() => root.render(<MachineRefusalsContext.Provider value={() => refusals}><Toasts><LiveEnvironment projectId="project" projectName="Bakery" workspaceName="Work" spaceId="workspace" workspace onOpenAgent={() => {}} runtimeContext={{ snapshot: snapshot([{ id: 'lab' }], ['src/a.ts']), onOpenTerminal: openTerminal }} /></Toasts></MachineRefusalsContext.Provider>));
  const disabled = (text: string) => buttons(text).map(button => button.disabled);
  await shown({ change: held, start: () => held, letGo: () => held, drive: null, free: false, terminal: () => null });
  expect([disabled('Attach machine'), disabled('Keep cloud'), disabled('Keep machine'), disabled('Sync now')]).toEqual([[true], [true], [true], [false]]);
  expect(document.querySelector('[aria-label="Machines"]')?.textContent).toContain(held);
  await chooseMenuItem('Lab actions', 'Detach');
  expect(document.body.textContent?.split(held)).toHaveLength(3);
  expect(rpc.detach).not.toHaveBeenCalled();

  await shown({ change: null, start: id => id === 'mbp' ? minas : null, letGo: () => null, drive: null, free: false, terminal: () => null });
  expect([disabled('Attach machine'), disabled('Keep cloud')]).toEqual([[false], [false]]);
  await click('Attach machine');
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  await act(async () => { items.find(item => item.textContent?.includes('MacBook Pro'))?.click(); });
  expect(document.body.textContent).toContain(minas);
  expect(rpc.cache).not.toHaveBeenCalled();
  await act(async () => { items.find(item => item.textContent?.includes('Sandbox'))?.click(); });
  expect(rpc.cache).toHaveBeenCalledWith({ projectId: 'project', workspaceId: 'workspace', machineId: 'sandbox' });
});

it('turns off running checks and setup, prompting the agent and a terminal for whoever may not, saying why', async () => {
  workspaceStatuses.receive({ type: 'status', projectId: 'project', workspaceId: 'workspace', status: emptyWorkspaceStatus });
  const held = 'Theo holds Work: ask for the handle', role = 'Your team role (Member) can’t manage team machines and browsers';
  const ask = vi.fn(async () => undefined);
  const shown = (refusals: MachineRefusals) => act(() => root.render(<MachineRefusalsContext.Provider value={() => refusals}><Toasts><LiveEnvironment projectId="project" projectName="Bakery" workspaceName="Work" spaceId="workspace" workspace onOpenAgent={() => {}} onAskAgent={ask} runtimeContext={{ snapshot: snapshot([{ id: 'lab' }]), onOpenTerminal: openTerminal }} /></Toasts></MachineRefusalsContext.Provider>));
  const allowed: MachineRefusals = { change: null, start: () => null, letGo: () => null, drive: null, free: false, terminal: () => null };
  await shown({ ...allowed, drive: held, terminal: () => role });
  expect([...buttons('Run checks'), ...buttons('Run in terminal'), ...buttons('Run')].map(button => button.disabled)).toEqual([true, true, true, true]);
  expect(document.querySelector('[aria-label="Setup"]')?.textContent).toContain(held);
  await chooseMenuItem('Lab actions', 'Open terminal');
  expect(document.body.textContent).toContain(role);
  // A refused item leaves its menu open.
  await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Run checks'))?.click(); });
  expect([rpc.createTerminal, rpc.runChecks].map(call => call.mock.calls.length)).toEqual([0, 0]);

  // A repository with no setup yet offers the agent's help.
  const bare = environment();
  reads.set('environment', { ...bare, executions: [], lifecycle: { ...bare.lifecycle, bundleJson: null } });
  await shown({ ...allowed, drive: held });
  expect(buttons('Configure with agent').map(button => button.disabled)).toEqual([true]);
  expect(document.querySelector('[aria-label="Overview"]')?.textContent).toContain(held);
  await shown(allowed);
  await click('Configure with agent');
  expect(ask).toHaveBeenCalledOnce();
});
