import { testGateway } from './gateway-support.js';
import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { ControlOperation } from '@gitspace/protocol';
import { RuntimeAttachmentSchema, type RuntimeAttachment } from '@gitspace/protocol-runtime';
import { CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { ArtifactsGitRemote } from '../src/artifacts-git-remote.js';
import { createMachineExecutor, type MachineExecutorRuntime } from '../src/runtime-executor.js';
import { receiveMachineNotices } from '../src/machine-notices.js';
import { ManualWorktreeClock } from './git-worktree-clock.js';

const projectId = 'project';
/** The machine holds attachments in this many workspaces, as the stalled machine did. */
const WORKSPACES = 22;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (status !== 0) throw new Error(stderr);
}

/** A cloud holding one attaching attachment of this machine in each of `WORKSPACES` workspaces. Its machine-wide read
 * never answers (until the read's own deadline), as a stuck workspace object made it. */
async function fleet(workspaceDeadlineMs = 60_000) {
  const root = await mkdtemp(join(tmpdir(), 'runtime-assignments-'));
  const spaces = join(root, 'spaces');
  const attachments = new Map<string, RuntimeAttachment>();
  for (let index = 0; index < WORKSPACES; index++) {
    const workspaceId = `workspace-${index}`;
    attachments.set(workspaceId, RuntimeAttachmentSchema.parse({ projectId, workspaceId, machineId: 'machine', attachmentId: `attachment-${index}`, generation: 0, checkout: { kind: 'shared', branch: 'main' }, state: 'attaching', capabilities: ['read', 'write', 'edit', 'checkpoint'], updatedAt: new Date().toISOString() }));
  }
  /** Each assignments read: the workspace it named, or null for the machine's. */
  const reads: Array<string | null> = [];
  /** Repository lists the cloud sends with a workspace's source; a workspace without one has no source. */
  const repositoryLists = new Map<string, Array<{ repoId: string; path: string }>>();
  /** Every heartbeat payload the machine sent. */
  const heartbeats: Array<Record<string, unknown>> = [];
  /** Every ready announcement the machine sent. */
  const readies: Array<Record<string, unknown>> = [];
  /** Settles with the next heartbeat payload. */
  let heartbeat = Promise.withResolvers<Record<string, unknown>>();
  /** Workspaces whose next reads never answer (until the read's own deadline). */
  const hanging = new Set<string>();
  /** Workspaces whose ready announcements the cloud refuses. */
  const refusingReady = new Set<string>();
  const never = (signal: AbortSignal | undefined) => {
    const aborted = Promise.withResolvers<never>();
    signal?.addEventListener('abort', () => aborted.reject(signal.reason), { once: true });
    return aborted.promise;
  };
  const AttachmentRequestSchema = z.object({ attachmentId: z.string() });
  const byAttachment = (payload: Record<string, unknown>) => {
    const { attachmentId } = AttachmentRequestSchema.parse(payload);
    const attachment = [...attachments.values()].find(item => item.attachmentId === attachmentId);
    if (!attachment) throw new Error(`Unknown attachment ${attachmentId}`);
    return attachment;
  };
  class FleetCloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S, signal?: AbortSignal): Promise<z.output<S>> {
      if (operation === 'runtime.assignments') {
        const { workspace } = z.object({ workspace: z.object({ projectId: z.string(), workspaceId: z.string() }).optional() }).parse(payload);
        reads.push(workspace?.workspaceId ?? null);
        if (!workspace || hanging.has(workspace.workspaceId)) await never(signal);
        const listed = [...attachments.values()].filter(item => item.state !== 'detached' && (!workspace || item.workspaceId === workspace.workspaceId));
        const source = (workspaceId: string) => {
          const repositories = repositoryLists.get(workspaceId);
          return repositories ? { ref: 'a'.repeat(40), commit: 'a'.repeat(40), requiresFiltersOrSubmodules: false, origin: null, repositories } : null;
        };
        return schema.parse({ assignments: listed.map(attachment => ({ grant: { attachment, executionSecret: 'secret' }, source: source(attachment.workspaceId) })) });
      }
      if (operation === 'runtime.attachment.ready') {
        readies.push(payload);
        const attachment = byAttachment(payload);
        if (refusingReady.has(attachment.workspaceId)) throw new Error('internal error; reference = ready refused');
        const ready = { ...attachment, state: 'ready' as const };
        attachments.set(attachment.workspaceId, ready);
        return schema.parse({ attachment: ready });
      }
      if (operation === 'runtime.attachment.cache.request') return schema.parse({});
      if (operation === 'runtime.heartbeat') {
        heartbeats.push(payload);
        heartbeat.resolve(payload);
        heartbeat = Promise.withResolvers();
        return schema.parse({ attachment: byAttachment(payload) });
      }
      if (operation === 'runtime.checkouts.retired') return schema.parse({ retired: [...archived] });
      throw new Error(`Unexpected operation: ${operation}`);
    }
  }
  const unavailable = async (): Promise<never> => { throw new Error('External service forbidden'); };
  class LocalGitRemote extends ArtifactsGitRemote {
    override async publishCheckpoint() {}
  }
  /** What each attach did, in order: a copy of the project's home is asked for, waited for and followed by its setup. */
  const steps: string[] = [];
  /** What the project's container engine was told, in order. */
  const engineSteps: string[] = [], engineRemoved = Promise.withResolvers<void>(), archived = new Set<string>();
  const clock = new ManualWorktreeClock();
  const runtime: MachineExecutorRuntime = await createMachineExecutor({ gateway: testGateway, environmentRevision: async () => null,
    environmentRoot: join(root, 'runtime'), managedSpaceRoot: spaces, machineId: 'machine',
    cloud: new FleetCloud({ baseUrl: 'https://assignments.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }),
    gitRemote: new LocalGitRemote({ credentials: unavailable }), prepareAttachment: async () => { steps.push('setup'); }, lifecycleRetired: async () => false,
    homes: {
      open: (project, workspaceId) => {
        steps.push(`open ${project} ${workspaceId}`);
        return { settle: async waiting => { waiting?.(); steps.push(`settle ${runtime.journal.attachments().find(item => item.attachment.workspaceId === workspaceId)?.attachment.cache?.home?.state}`); return { state: 'copied', madeAt: '2026-12-25T10:00:00.000Z' }; } };
      },
      keep: async project => { steps.push(`keep ${project}`); },
    },
    commitSnapshot: async (_local, candidate) => candidate,
    submoduleEnvironments: async () => [],
    checkpointClock: clock, checkpointEvents: () => () => {},
    assignmentsReadDeadlines: { machine: 60_000, workspace: workspaceDeadlineMs },
    forceRetireArchived: true,
    engines: {
      settle: async () => {
        const closed = runtime.journal.attachments().filter(item => item.attachment.state === 'detached').map(item => item.attachment.workspaceId);
        engineSteps.push(`settle without ${closed.join(', ')}`);
      },
      leave: async (_project, rootPath) => { engineSteps.push(`leave ${basename(rootPath)}, ${existsSync(rootPath) ? 'still there' : 'gone'}`); },
      remove: async project => { engineSteps.push(`remove ${project}`); engineRemoved.resolve(); },
    },
  });
  cleanups.push(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  return {
    runtime, clock, reads, hanging, refusingReady, repositoryLists, heartbeats, readies, steps, spaces, nextHeartbeat: () => heartbeat.promise,
    /** Puts a checkout on disk for the workspace, one repository in each of `folders`, so its attach can complete. */
    checkout: async (workspaceId: string, folders: readonly string[] = ['.']) => {
      for (const folder of folders) {
        const path = join(spaces, projectId, workspaceId, folder);
        await mkdir(path, { recursive: true });
        await git(path, 'init', '-b', 'main');
        await git(path, 'config', 'user.name', 'Assignments proof');
        await git(path, 'config', 'user.email', 'proof@example.invalid');
        await writeFile(join(path, 'tracked.txt'), `${workspaceId}\n`);
        await git(path, 'add', '.');
        await git(path, 'commit', '-m', 'base');
      }
    },
    /** The machine's own record of the workspace's attachment. */
    local: (workspaceId: string) => runtime.journal.attachments().find(item => item.attachment.workspaceId === workspaceId)?.attachment.state ?? null,
    cloudState: (workspaceId: string) => attachments.get(workspaceId)?.state,
    engineSteps, engineRemoved: engineRemoved.promise,
    /** The workspace is archived: its attachment ends and the cloud calls its checkout retired. */
    archive: (workspaceId: string) => {
      const attachment = attachments.get(workspaceId);
      if (attachment) attachments.set(workspaceId, { ...attachment, state: 'detached' });
      archived.add(workspaceId);
    },
  };
}

test('an assignments notice naming a workspace attaches it with one read of that workspace, while the machine-wide read hangs', async () => {
  const { runtime, clock, reads, checkout, local, cloudState } = await fleet();
  await checkout('workspace-7');
  // The startup catch-up is machine-wide, and hangs.
  expect(reads).toEqual([null]);
  reads.length = 0;
  const work: Array<Promise<void>> = [];
  receiveMachineNotices([{ topics: ['assignments'], workspaceId: 'workspace-7', projectId }], {
    projectOf: () => null, connected: () => {},
    assignments: workspace => { const read = runtime.sync(workspace ?? undefined); work.push(read); return read; },
    snapshot: async () => {}, release: async () => {}, devices: () => {}, settings: async () => {}, environment: () => {},
    failed: (topic, error) => { throw new Error(`${topic}: ${String(error)}`); },
  });
  await clock.until(Promise.all(work), 8_000);
  expect(reads).toEqual(['workspace-7']);
  expect(local('workspace-7')).toBe('ready');
  expect(cloudState('workspace-7')).toBe('ready');
}, 15_000);

test('an attach asks for its copy of the project home first, waits for it before setup, and says what the workspace got', async () => {
  const { runtime, clock, steps, checkout, readies } = await fleet();
  await checkout('workspace-5');
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-5' }), 8_000);
  expect(readies).toHaveLength(1);
  expect(steps).toEqual(['open project workspace-5', 'settle copying', 'setup', 'keep project']);
  expect(runtime.journal.attachments().find(item => item.attachment.workspaceId === 'workspace-5')?.attachment.cache?.home).toEqual({ state: 'copied', madeAt: '2026-12-25T10:00:00.000Z' });
}, 15_000);

test('an archived workspace’s containers go before its checkout does, and all the project’s engine kept only with its last checkout', async () => {
  const { runtime, clock, checkout, archive, engineSteps, engineRemoved, spaces } = await fleet();
  for (const workspaceId of ['workspace-1', 'workspace-2']) {
    await checkout(workspaceId);
    await clock.until(runtime.sync({ projectId, workspaceId }), 8_000);
  }
  engineSteps.length = 0;
  archive('workspace-1');
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-1' }), 8_000);
  archive('workspace-2');
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-2' }), 8_000);
  await engineRemoved;
  expect(engineSteps.filter(step => !step.startsWith('settle'))).toEqual(['leave workspace-1, still there', 'leave workspace-2, still there', `remove ${projectId}`]);
  // Told each time a workspace closed, before anything of it was deleted.
  expect(engineSteps[0]).toBe('settle without workspace-1');
  expect(existsSync(join(spaces, projectId))).toBe(false);
}, 20_000);

test('a workspace read never releases another workspace\'s checkout', async () => {
  const { runtime, clock, reads, checkout, local } = await fleet();
  await checkout('workspace-1');
  await checkout('workspace-2');
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-1' }), 8_000);
  expect(local('workspace-1')).toBe('ready');
  reads.length = 0;
  // workspace-2's assignments do not list workspace-1's attachment.
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-2' }), 8_000);
  expect(reads).toEqual(['workspace-2']);
  expect(local('workspace-2')).toBe('ready');
  expect(local('workspace-1')).toBe('ready');
}, 15_000);

test('using a workspace whose assignments read timed out says which read failed, when, and that it is read again', async () => {
  const { runtime, clock, reads, hanging, refusingReady, checkout, local } = await fleet(50);
  await checkout('workspace-3');
  // The attach fails at its last step, so the machine holds the attachment while it is not ready.
  refusingReady.add('workspace-3');
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-3' }), 8_000);
  expect(local('workspace-3')).toBe('attaching');
  hanging.add('workspace-3');
  reads.length = 0;
  const used = runtime.useWorkspace('workspace-3');
  await expect(clock.until(used, 8_000)).rejects.toThrow(/The workspace checkout on this machine is not ready: .*the machine's assignments read for this workspace failed at \d{4}-\d\d-\d\dT[\d:.]+Z: Reading the assignments of workspace workspace-3 timed out after 0\.05 s; the next use of the workspace reads them again/u);
  // The use read that workspace alone, never waiting on the machine-wide read that still hangs.
  expect(reads).toEqual(['workspace-3']);
}, 15_000);

test('an assignment of two repositories in subfolders attaches with each checked out at its folder', async () => {
  const { runtime, clock, repositoryLists, checkout, local } = await fleet();
  await checkout('workspace-4', ['web', 'api']);
  repositoryLists.set('workspace-4', [{ repoId: 'web', path: 'web' }, { repoId: 'api', path: 'api' }]);
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-4' }), 8_000);
  expect(local('workspace-4')).toBe('ready');
  expect(runtime.journal.attachments().find(item => item.attachment.workspaceId === 'workspace-4')?.repositories).toEqual([{ repoId: 'web', path: 'web' }, { repoId: 'api', path: 'api' }]);
}, 15_000);

test('a two-repository checkout\'s ready receipt and reports cover every repository', async () => {
  const { runtime, clock, repositoryLists, checkout, local, readies, heartbeats, nextHeartbeat, spaces } = await fleet();
  await checkout('workspace-6', ['web', 'api']);
  // Each repository's LFS restore left a receipt of a file held back, at its path in that repository.
  for (const { folder, path } of [{ folder: 'web', path: 'big.bin' }, { folder: 'api', path: 'model.bin' }]) {
    await writeFile(join(spaces, projectId, 'workspace-6', folder, '.git', 'gitspace-lfs-restored.json'), JSON.stringify([{ path, outcome: 'omitted' }]));
  }
  repositoryLists.set('workspace-6', [{ repoId: 'web', path: 'web' }, { repoId: 'api', path: 'api' }]);
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-6' }), 8_000);
  expect(local('workspace-6')).toBe('ready');
  // Paths are the workspace's.
  expect(readies.at(-1)?.lfsRestored).toEqual([{ path: 'web/big.bin', outcome: 'omitted' }, { path: 'api/model.bin', outcome: 'omitted' }]);
  for (const folder of ['web', 'api']) expect(await Bun.file(join(spaces, projectId, 'workspace-6', folder, '.git', 'gitspace-lfs-restored.json')).exists()).toBe(false);
  // The observation settles after the attach: the clock runs until it is reported.
  const reported = heartbeats.find(beat => beat.workspaceId === 'workspace-6') ?? await clock.until(nextHeartbeat(), 8_000);
  const observation = z.object({ executionObservation: z.object({ materializedCommits: z.record(z.string(), z.string().nullable()).optional() }) }).parse(reported);
  // The first repository's version is `materializedCommit`; every other's is reported by its id.
  expect(Object.keys(observation.executionObservation.materializedCommits ?? {})).toEqual(['api']);
}, 15_000);

test('a checkout keeps the repository list its assignment sent', async () => {
  const { runtime, clock, repositoryLists, checkout, local } = await fleet();
  await checkout('workspace-5');
  repositoryLists.set('workspace-5', [{ repoId: 'origin', path: '.' }]);
  await clock.until(runtime.sync({ projectId, workspaceId: 'workspace-5' }), 8_000);
  expect(local('workspace-5')).toBe('ready');
  expect(runtime.journal.attachments().find(item => item.attachment.workspaceId === 'workspace-5')?.repositories).toEqual([{ repoId: 'origin', path: '.' }]);
}, 15_000);
