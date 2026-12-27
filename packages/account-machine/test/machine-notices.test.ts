import { testGateway } from './gateway-support.js';
import { afterEach, expect, jest, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { RELAY_NOTICE_TOPICS, type ControlOperation, type DeploymentStatus, type RelayNotice, type RelayNoticeTopic } from '@gitspace/protocol';
import { CloudControlError, CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { createMachineExecutor, type MachineExecutorRuntime } from '../src/runtime-executor.js';
import { createNoticeRetries, receiveMachineNotices, type MachineNoticeTargets } from '../src/machine-notices.js';
import { ReleaseFollower } from '../src/release-follower.js';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const unavailable = async (): Promise<never> => { throw new Error('External service forbidden'); };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
/** Far longer than any interval the machine ever polled on. */
const IDLE_MS = 10 * 60_000;
/** Stacks of the recurring timers GitSpace code schedules; runtime internals (an HTTP server's connection sweep) are
 * not ours. */
function gitspaceIntervals(): string[] {
  const original = globalThis.setInterval;
  const scheduled: string[] = [];
  globalThis.setInterval = new Proxy(original, {
    apply(target, thisArg, args) {
      const stack = new Error().stack ?? '';
      if (/packages\/(account-machine|runtime-machine)\/src\//u.test(stack)) scheduled.push(stack);
      return Reflect.apply(target, thisArg, args);
    },
  });
  cleanups.push(async () => { globalThis.setInterval = original; });
  return scheduled;
}

/** An executor whose machine-wide assignment reads are counted and answered only when the test says so. */
async function countedExecutor() {
  const root = await mkdtemp(join(tmpdir(), 'machine-notices-'));
  const reads: Array<PromiseWithResolvers<void>> = [];
  class CountingCloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      if (operation !== 'runtime.assignments' || payload.workspace !== undefined) throw new Error(`Unexpected operation: ${operation}`);
      const read = Promise.withResolvers<void>();
      reads.push(read);
      await read.promise;
      return schema.parse({ assignments: [] });
    }
  }
  const runtime: MachineExecutorRuntime = await createMachineExecutor({ gateway: testGateway, environmentRevision: async () => null,
    environmentRoot: join(root, 'runtime'), managedSpaceRoot: join(root, 'spaces'), machineId: 'machine',
    cloud: new CountingCloud({ baseUrl: 'https://notices.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new ArtifactsGitRemote({ credentials: unavailable }), prepareAttachment: async () => {}, lifecycleRetired: async () => false, submoduleEnvironments: unavailable,
    commitSnapshot: unavailable,
  });
  cleanups.push(async () => {
    for (const read of reads) read.resolve();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  return { runtime, reads };
}

function targets(overrides: Partial<MachineNoticeTargets>): MachineNoticeTargets {
  return {
    projectOf: () => null, connected: () => {},
    assignments: async () => {}, snapshot: async () => {}, release: async () => {}, devices: () => {}, settings: async () => {}, environment: () => {},
    failed: (topic, error) => { throw new Error(`${topic}: ${String(error)}`); },
    ...overrides,
  };
}

test('a new connection lets the machine\'s own update go first; a notice of a release or of one workspace does not', () => {
  const order: string[] = [];
  const deliver = (notices: RelayNotice[]) => {
    order.length = 0;
    receiveMachineNotices(notices, targets({ connected: () => { order.push('connected'); }, assignments: async () => { order.push('assignments'); }, snapshot: async () => { order.push('snapshot'); }, release: async () => { order.push('release'); } }));
    return order.join(' ');
  };
  expect(deliver([{ topics: [...RELAY_NOTICE_TOPICS] }])).toBe('connected assignments release');
  expect(deliver([{ topics: ['release'] }])).toBe('release');
  expect(deliver([{ topics: ['workspace.snapshot'], workspaceId: 'workspace-a' }, { topics: ['release'] }])).toBe('snapshot release');
});

test('assignments are read at startup and on notices only: a notice costs one read, notices during a read one more', async () => {
  const intervals = gitspaceIntervals();
  const { runtime, reads } = await countedExecutor();
  await settle();
  // Startup reads once and schedules nothing recurring.
  expect(reads).toHaveLength(1);
  expect(intervals).toEqual([]);
  reads[0]!.resolve();
  await settle();
  const deliver = (notices: RelayNotice[]) => receiveMachineNotices(notices, targets({ assignments: workspace => runtime.sync(workspace ?? undefined), snapshot: () => runtime.refreshWorkspace('unused') }));
  // Every topic at once (the reconnect catch-up): one machine-wide read also covers every workspace snapshot.
  deliver([{ topics: [...RELAY_NOTICE_TOPICS] }, { topics: ['workspace.snapshot'], workspaceId: 'workspace-a' }]);
  await settle();
  expect(reads).toHaveLength(2);
  // Notices naming workspaces whose project the machine cannot tell read the machine's assignments.
  for (let index = 0; index < 5; index++) deliver([{ topics: ['assignments'], workspaceId: `workspace-${index}` }]);
  await settle();
  expect(reads).toHaveLength(2);
  reads[1]!.resolve();
  await settle();
  expect(reads).toHaveLength(3);
  reads[2]!.resolve();
  await settle();
  expect(reads).toHaveLength(3);
  expect(intervals).toEqual([]);
});

test('a release notice nudges the follower to read deployment status once; nothing else reads it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'machine-notices-release-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  jest.useFakeTimers();
  const statuses: Array<PromiseWithResolvers<DeploymentStatus>> = [];
  const status: DeploymentStatus = {
    launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: null, frontend: null, updatedAt: new Date(0).toISOString() },
    current: { worker: { sha: null, version: null }, machines: {} }, releases: [],
  };
  const follower = new ReleaseFollower({
    authority: {
      deploymentStatus: () => { const read = Promise.withResolvers<DeploymentStatus>(); statuses.push(read); return read.promise; },
      reportMachineApplied: unavailable, reportMachineChannelApplied: async () => {},
      machineProtocol: async () => ({ version: 1, required: 1 as const, state: 'ready' as const, releaseSha: null, error: null }),
    },
    blobs: { get: async () => null }, machineId: 'machine', environmentRoot: root,
    hostUrl: null, controlToken: null, runningMachineSha: null, generation: null,
    onError: error => { throw error; },
  });
  const started = follower.start();
  await settle();
  expect(statuses).toHaveLength(1);
  // Release notices during the startup pass share one follow-up pass.
  receiveMachineNotices([{ topics: ['release'] }], targets({ release: () => follower.nudge() }));
  receiveMachineNotices([{ topics: ['release', 'devices'] }], targets({ release: () => follower.nudge() }));
  statuses[0]!.resolve(status);
  await started;
  await settle();
  expect(statuses).toHaveLength(2);
  statuses[1]!.resolve(status);
  await settle();
  jest.advanceTimersByTime(IDLE_MS);
  await settle();
  expect(statuses).toHaveLength(2);
});

test('a settings notice naming workspaces (a change of their holders) re-applies only theirs; any other, every checkout', () => {
  const applied: Array<string[] | null> = [];
  const deliver = (notices: RelayNotice[]) => receiveMachineNotices(notices, targets({ settings: async workspaceIds => { applied.push(workspaceIds === null ? null : [...workspaceIds].sort()); } }));
  deliver([{ topics: ['settings'], workspaceId: 'workspace-b' }, { topics: ['settings'], workspaceId: 'workspace-a' }]);
  deliver([{ topics: ['settings'], workspaceId: 'workspace-a' }, { topics: ['settings'] }]);
  deliver([{ topics: ['assignments'], workspaceId: 'workspace-a' }]);
  expect(applied).toEqual([['workspace-a', 'workspace-b'], null]);
});

test('a read that keeps failing has one retry waiting at a time, however many notices fail meanwhile', () => {
  const timers: Array<{ run: () => void; delayMs: number }> = [];
  const reads: RelayNoticeTopic[] = [];
  const retries = createNoticeRetries(topic => { reads.push(topic); }, (run, delayMs) => { timers.push({ run, delayMs }); });
  const next = () => {
    const timer = timers.at(-1);
    if (!timer) throw new Error('No retry is waiting');
    timer.run();
  };
  // Three notices fail while the first retry waits: one retry, at the first failure's wait.
  retries.failed('settings');
  retries.failed('settings');
  retries.failed('settings');
  expect(timers.map(timer => timer.delayMs)).toEqual([2_000]);
  next();
  expect(reads).toEqual(['settings']);
  // Each failure since lengthens the wait, up to a minute.
  retries.failed('settings');
  expect(timers.at(-1)?.delayMs).toBe(16_000);
  for (let attempt = 0; attempt < 3; attempt++) { next(); retries.failed('settings'); }
  expect(timers.at(-1)?.delayMs).toBe(60_000);
  expect(timers).toHaveLength(5);
  // A read that succeeds starts the waits over.
  retries.settled('settings');
  next();
  retries.failed('settings');
  expect(timers.at(-1)?.delayMs).toBe(2_000);
  // A failed workspace read waits as the assignments read that replaces it.
  next();
  retries.failed('workspace.snapshot');
  retries.failed('assignments');
  next();
  expect(reads.at(-1)).toBe('assignments');
  expect(timers).toHaveLength(7);
});

test('a burst of assignments notices naming workspaces reads each of those workspaces, never the machine\'s', async () => {
  const reads: Array<string | null> = [];
  const notices: RelayNotice[] = [];
  // Ten from a cloud that names the project; two from an earlier cloud that does not, for workspaces the machine holds.
  for (let index = 0; index < 10; index++) notices.push({ topics: ['assignments'], workspaceId: `workspace-${index}`, projectId: 'project' });
  notices.push({ topics: ['assignments', 'workspace.snapshot'], workspaceId: 'held-a' }, { topics: ['assignments'], workspaceId: 'held-b' });
  for (const notice of notices) {
    receiveMachineNotices([notice], targets({
      projectOf: workspaceId => workspaceId.startsWith('held-') ? 'project' : null,
      assignments: async workspace => { reads.push(workspace ? `${workspace.projectId}/${workspace.workspaceId}` : null); },
      snapshot: async workspaceId => { reads.push(`snapshot ${workspaceId}`); },
    }));
  }
  await settle();
  expect(reads).toEqual(notices.map(notice => `project/${notice.workspaceId}`));
});

test('a workspace read that fails is retried for that workspace alone; one the cloud refuses reads the machine\'s', async () => {
  const timers: Array<{ run: () => void; delayMs: number }> = [];
  const reads: Array<string | null> = [];
  const failing = new Map<string, Error>([
    ['workspace-a', new Error('Reading the assignments of workspace workspace-a timed out after 20 s')],
    ['workspace-d', new CloudControlError('Runtime project is unavailable', null)],
  ]);
  const noticeTargets = targets({
    assignments: async workspace => {
      reads.push(workspace?.workspaceId ?? null);
      const failure = workspace && failing.get(workspace.workspaceId);
      if (failure) { failing.delete(workspace.workspaceId); throw failure; }
    },
    failed: (topic, _error, workspace) => retries.failed(topic, workspace),
  });
  const retries = createNoticeRetries((topic, workspace) => receiveMachineNotices([{ topics: [topic], ...workspace }], noticeTargets), (run, delayMs) => { timers.push({ run, delayMs }); });
  receiveMachineNotices(['workspace-a', 'workspace-b', 'workspace-c'].map(workspaceId => ({ topics: ['assignments'], workspaceId, projectId: 'project' })), noticeTargets);
  await settle();
  expect(reads).toEqual(['workspace-a', 'workspace-b', 'workspace-c']);
  expect(timers.map(timer => timer.delayMs)).toEqual([2_000]);
  timers[0]!.run();
  await settle();
  expect(reads.slice(3)).toEqual(['workspace-a']);
  receiveMachineNotices([{ topics: ['assignments'], workspaceId: 'workspace-d', projectId: 'project' }], noticeTargets);
  await settle();
  expect(reads.slice(4)).toEqual(['workspace-d', null]);
  expect(timers).toHaveLength(1);
});
