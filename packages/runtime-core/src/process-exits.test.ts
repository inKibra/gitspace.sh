import { expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Harness, createRegistry, defineExtension } from '@earendil-works/pi-durable';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import { BACKGROUND_CONTEXT, withAbortSignal, awaitWithContext } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { ProcessSupervisor, DaemonRequestSchema } from '@gitspace/supervisor';
import { PROCESS_INSTANCE_REPLACED } from '@gitspace/supervisor/protocol';
import { PROCESS_CONTROL_UNADMITTED, PROCESS_MACHINE_DETACHED, RuntimeProcArgumentsSchema, type RuntimeToolResult } from '@gitspace/protocol-runtime';
import { ProcessExitsDoc, createProcessExitTask, recordMachineReconnection, recordProcessExit, type JobServices } from './jobs.js';

const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };

for (const mode of ['exit', 'offline exit', 'Stop', 'Stop while unreachable', 'Stop offline restart', 'automatic restart'] as const) test(`durable process ${mode} delivers each exit once and remains settled after harness restart`, async () => {
  const stopping = mode === 'Stop' || mode === 'Stop while unreachable' || mode === 'Stop offline restart';
  const restarting = mode === 'automatic restart';
  const rootPath = await mkdtemp(join(tmpdir(), 'durable-process-event-'));
  const supervisor = new ProcessSupervisor(rootPath);
  await supervisor.recover();
  const observed = Promise.withResolvers<void>();
  const delivered: Parameters<JobServices['deliverConversationEvent']>[0][] = [];
  const unavailableStop = Promise.withResolvers<void>();
  const unavailableObservation = Promise.withResolvers<void>();
  let reachable = mode !== 'Stop while unreachable' && mode !== 'Stop offline restart' && mode !== 'offline exit';
  const stopAttempts: string[] = [];
  const services: JobServices = {
    execute: unused, reconcile: unused, cancel: unused, jobScope: unused, controlJob: unused,
    async wakeAt() { harness.resume(); },
    async observeProcess(input) {
      if (!reachable && !stopping) {
        unavailableObservation.resolve();
        throw new Error('Original process machine is unreachable');
      }
      const observation = RuntimeProcArgumentsSchema.parse(input.args);
      if (observation.op !== 'status') throw new Error('Unexpected observation');
      const args = DaemonRequestSchema.parse({ ...observation, op: 'describe' });
      const result = await supervisor.request(args);
      observed.resolve();
      return { status: 'completed', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
    async stopProcess(input) {
      stopAttempts.push(input.attemptId);
      if (!reachable) {
        unavailableStop.resolve();
        return { status: 'interrupted', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: 'Original process machine is unreachable' }] };
      }
      const result = await supervisor.request(DaemonRequestSchema.parse(input.args));
      return { status: 'completed', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
    async deliverConversationEvent(input) { delivered.push(input); },
  };
  const task = createProcessExitTask(services);
  const registry = createRegistry(); registry.install(defineExtension({ name: 'process-events', tasks: [task] }));
  const storage = await openNodeJsonlStorage(join(rootPath, 'session'), BACKGROUND_CONTEXT);
  let harness = await Harness.open(storage, { registry, models: createModels() }, BACKGROUND_CONTEXT);
  const context = withAbortSignal(AbortSignal.timeout(4000), BACKGROUND_CONTEXT);
  try {
    const root = await harness.root(context);
    const started = await supervisor.request({ op: 'start', spec: { name: 'owned', application: stopping ? '/bin/sleep' : '/bin/sh', args: stopping ? ['30'] : ['-c', restarting ? 'if [ -e restarted ]; then exit 0; else touch restarted; exit 7; fi' : 'exit 7'], cwd: rootPath, env: {}, pty: false, persist: true, detached: false, restart: restarting ? 'on-failure' : 'no' } });
    if (started.op !== 'start') throw new Error('Unexpected start result');
    if (!stopping) await supervisor.request({ op: 'wait', name: 'owned', for: 'exit', timeoutMs: 1000 });
    if (restarting) {
      // This exercises the supervisor's real restart timer and real process exit, not a fake scheduler.
      const deadline = Date.now() + 2000;
      for (;;) {
        const current = await supervisor.request({ op: 'describe', name: 'owned' });
        if (current.op === 'describe' && current.daemon.restartCount === 1 && current.daemon.state === 'exited') break;
        if (Date.now() >= deadline) throw new Error('Automatic process restart did not complete');
        await delay(10);
      }
    }
    const id = await harness.commit(tx => tx.createTask(task, { originAttemptId: 'accepted-start', daemonId: started.daemon.id, restartCount: 0, args: { op: 'status', name: 'owned', instanceId: started.daemon.id, restartCount: 0 } }, { conversationId: root.id, ownership: { kind: 'conversation' }, background: true }), context);
    harness.resume();
    if (mode === 'offline exit') {
      await awaitWithContext(unavailableObservation.promise, context);
      await harness.close(BACKGROUND_CONTEXT);
      reachable = true;
      harness = await Harness.open(await openNodeJsonlStorage(join(rootPath, 'session'), BACKGROUND_CONTEXT), { registry, models: createModels() }, BACKGROUND_CONTEXT);
      harness.resume();
    }
    if (stopping) {
      await awaitWithContext(observed.promise, context);
      const stopped = root.abort(context, { background: true });
      if (mode === 'Stop offline restart') {
        const closedAbort = stopped.catch(() => undefined);
        await awaitWithContext(unavailableStop.promise, context);
        await harness.close(BACKGROUND_CONTEXT);
        await closedAbort;
        reachable = true;
        harness = await Harness.open(await openNodeJsonlStorage(join(rootPath, 'session'), BACKGROUND_CONTEXT), { registry, models: createModels() }, BACKGROUND_CONTEXT);
        harness.resume();
      } else {
        if (mode === 'Stop while unreachable') {
          await awaitWithContext(unavailableStop.promise, context);
          reachable = true;
          harness.resume();
        }
        await stopped;
      }
    }
    const settled = await harness.waitForTask(id, context);
    expect(settled.state.outcome.status).toBe(stopping ? 'aborted' : 'completed');
    expect(delivered).toHaveLength(restarting ? 2 : 1);
    expect(delivered[0]?.kind).toBe('process-exited');
    expect(delivered[0]?.requestId).toBe(`process-exited:${started.daemon.id}:0`);
    expect(delivered[0]?.payload).toMatchObject({ id: started.daemon.id, state: 'exited', ...(stopping ? {} : { exitCode: 7 }) });
    if (mode === 'Stop while unreachable') expect(new Set(stopAttempts).size).toBeGreaterThan(1);
    if (restarting) {
      expect(delivered[1]?.requestId).toBe(`process-exited:${started.daemon.id}:1`);
      expect(delivered[1]?.payload).toMatchObject({ id: started.daemon.id, restartCount: 1, state: 'exited', exitCode: 0 });
    }
    await harness.close(BACKGROUND_CONTEXT);
    harness = await Harness.open(await openNodeJsonlStorage(join(rootPath, 'session'), BACKGROUND_CONTEXT), { registry, models: createModels() }, BACKGROUND_CONTEXT);
    await harness.waitForTask(id, context);
    expect(delivered).toHaveLength(restarting ? 2 : 1);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await supervisor.request({ op: 'shutdown' });
    await rm(rootPath, { recursive: true, force: true });
  }
}, 8000);

test('a watch checks its machine once, then ends on the machine\'s exit report without checking again', async () => {
  const rootPath = await mkdtemp(join(tmpdir(), 'process-exit-report-'));
  const supervisor = new ProcessSupervisor(rootPath);
  await supervisor.recover();
  const observed = Promise.withResolvers<void>();
  let observations = 0;
  const delivered: Parameters<JobServices['deliverConversationEvent']>[0][] = [];
  const services: JobServices = {
    execute: unused, reconcile: unused, cancel: unused, jobScope: unused, controlJob: unused, stopProcess: unused,
    async wakeAt() {},
    async observeProcess(input) {
      observations++;
      const observation = RuntimeProcArgumentsSchema.parse(input.args);
      if (observation.op !== 'status') throw new Error('Unexpected observation');
      const result = await supervisor.request(DaemonRequestSchema.parse({ ...observation, op: 'describe' }));
      observed.resolve();
      return { status: 'completed', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
    async deliverConversationEvent(input) { delivered.push(input); },
  };
  const task = createProcessExitTask(services);
  const registry = createRegistry(); registry.install(defineExtension({ name: 'process-events', tasks: [task] }));
  const harness = await Harness.open(await openNodeJsonlStorage(join(rootPath, 'session'), BACKGROUND_CONTEXT), { registry, models: createModels() }, BACKGROUND_CONTEXT);
  const context = withAbortSignal(AbortSignal.timeout(4000), BACKGROUND_CONTEXT);
  try {
    const root = await harness.root(context);
    const started = await supervisor.request({ op: 'start', spec: { name: 'server', application: '/bin/sleep', args: ['30'], cwd: rootPath, env: {}, pty: false, persist: true, detached: false, restart: 'no' } });
    if (started.op !== 'start') throw new Error('Unexpected start result');
    const id = await harness.commit(tx => tx.createTask(task, { originAttemptId: 'accepted-start', daemonId: started.daemon.id, restartCount: 0, args: { op: 'status', name: 'server', instanceId: started.daemon.id, restartCount: 0 } }, { conversationId: root.id, ownership: { kind: 'conversation' }, background: true }), context);
    harness.resume();
    await awaitWithContext(observed.promise, context);
    // The machine sees the exit and reports it, as it would for a process stopped outside the conversation.
    const stopped = await supervisor.request({ op: 'stop', name: 'server' });
    if (stopped.op !== 'stop') throw new Error('Unexpected stop result');
    await harness.commit(async tx => { recordProcessExit(await tx.doc(ProcessExitsDoc), stopped.daemon, Date.now()); }, context);
    const settled = await harness.waitForTask(id, context);
    expect(settled.state.outcome).toMatchObject({ status: 'completed' });
    expect(observations).toBe(1);
    expect(delivered.map(event => event.requestId)).toEqual([`process-exited:${started.daemon.id}:0`]);
    expect((await harness.snapshot(ProcessExitsDoc, context))?.exits).toEqual({});
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await supervisor.request({ op: 'shutdown' });
    await rm(rootPath, { recursive: true, force: true });
  }
}, 8000);

/** A watch over a real `sleep` the supervisor runs; `services` replaces any of the watch's services. */
async function watched(services: (supervisor: ProcessSupervisor) => Partial<JobServices>, now?: () => number) {
  const rootPath = await mkdtemp(join(tmpdir(), 'process-exit-wake-'));
  const supervisor = new ProcessSupervisor(rootPath);
  await supervisor.recover();
  let observed = Promise.withResolvers<void>();
  const reports: string[] = [];
  const task = createProcessExitTask({
    execute: unused, reconcile: unused, cancel: unused, jobScope: unused, controlJob: unused, stopProcess: unused, wakeAt: unused, deliverConversationEvent: async () => {},
    async observeProcess(input) {
      const observation = RuntimeProcArgumentsSchema.parse(input.args);
      if (observation.op !== 'status') throw new Error('Unexpected observation');
      const result = await supervisor.request(DaemonRequestSchema.parse({ ...observation, op: 'describe' }));
      const done = observed; observed = Promise.withResolvers(); done.resolve();
      return { status: 'completed', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
    ...services(supervisor),
  });
  const registry = createRegistry(); registry.install(defineExtension({ name: 'process-events', tasks: [task] }));
  const harness = await Harness.open(await openNodeJsonlStorage(join(rootPath, 'session'), BACKGROUND_CONTEXT), { registry, models: createModels(), ...(now ? { now } : {}), onReport: report => { reports.push(report.error instanceof Error ? report.error.message : String(report.error)); } }, BACKGROUND_CONTEXT);
  const root = await harness.root(BACKGROUND_CONTEXT);
  const started = await supervisor.request({ op: 'start', spec: { name: 'server', application: '/bin/sleep', args: ['30'], cwd: rootPath, env: {}, pty: false, persist: true, detached: false, restart: 'no' } });
  if (started.op !== 'start') throw new Error('Unexpected start result');
  const id = await harness.commit(tx => tx.createTask(task, { originAttemptId: 'accepted-start', daemonId: started.daemon.id, restartCount: 0, args: { op: 'status', name: 'server', instanceId: started.daemon.id, restartCount: 0 } }, { conversationId: root.id, ownership: { kind: 'conversation' }, background: true }), BACKGROUND_CONTEXT);
  return {
    harness, root, id, reports,
    /** Resolves on the next observation of the machine. */
    observed: () => observed.promise,
    async close() { await harness.close(BACKGROUND_CONTEXT); await supervisor.request({ op: 'shutdown' }); await rm(rootPath, { recursive: true, force: true }); },
  };
}

test('a running process\'s watch arms no wake, and checks its machine again when a machine reconnects', async () => {
  const wakes: number[] = [];
  const f = await watched(() => ({ async wakeAt(at) { wakes.push(at); } }));
  const context = withAbortSignal(AbortSignal.timeout(4000), BACKGROUND_CONTEXT);
  try {
    const first = f.observed();
    f.harness.resume();
    await awaitWithContext(first, context);
    const second = f.observed();
    await f.harness.commit(async tx => { recordMachineReconnection(await tx.doc(ProcessExitsDoc)); }, context);
    await awaitWithContext(second, context);
    expect(wakes).toEqual([]);
  } finally { await f.close(); }
}, 8000);

test('a Stop its machine does not confirm backs off while it fails, then waits for a reconnection, and is reported once', async () => {
  // The clock moves only when the alarm the task asks for fires.
  let now = Date.now();
  const delays: number[] = [];
  let reachable = false, attempts = 0;
  const lastTimedTry = Promise.withResolvers<void>();
  const f = await watched(supervisor => ({
    async wakeAt(at) { delays.push(at - now); now = at; },
    async stopProcess(input) {
      if (++attempts === 12) lastTimedTry.resolve();
      if (!reachable) return { status: 'interrupted', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: 'Original process machine is unreachable' }] };
      return { status: 'completed', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: JSON.stringify(await supervisor.request(DaemonRequestSchema.parse(input.args))) }] };
    },
  }), () => now);
  const context = withAbortSignal(AbortSignal.timeout(4000), BACKGROUND_CONTEXT);
  try {
    const observed = f.observed();
    f.harness.resume();
    await awaitWithContext(observed, context);
    const stopping = f.root.abort(context, { background: true });
    await awaitWithContext(lastTimedTry.promise, context);
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000]);
    // The machine comes back: the stop is tried again at once, and nothing armed a wake meanwhile.
    reachable = true;
    await f.harness.commit(async tx => { recordMachineReconnection(await tx.doc(ProcessExitsDoc)); }, context);
    await stopping;
    expect((await f.harness.waitForTask(f.id, context)).state.outcome).toMatchObject({ status: 'aborted', reason: 'Conversation stopped' });
    expect([attempts, delays.length]).toEqual([13, 11]);
    // The report names the machine's answer.
    expect(f.reports).toEqual(['Owned process stop remains unresolved: Original process machine is unreachable']);
  } finally { await f.close(); }
}, 8000);

test('a Stop its machine keeps refusing adds no entry to the waiting conversation, across its tries and reconnections', async () => {
  let now = Date.now();
  let refusing = true, attempts = 0;
  let tried = Promise.withResolvers<void>();
  const f = await watched(supervisor => ({
    async wakeAt(at) { now = at; },
    async stopProcess(input) {
      // Each run of tries ends after 12; the conversation then waits for a reconnection.
      if (++attempts % 12 === 0) tried.resolve();
      if (refusing) return { status: 'interrupted', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: 'Original process machine is unreachable' }] };
      return { status: 'completed', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: JSON.stringify(await supervisor.request(DaemonRequestSchema.parse(input.args))) }] };
    },
  }), () => now);
  const context = withAbortSignal(AbortSignal.timeout(4000), BACKGROUND_CONTEXT);
  const entries = async () => (await f.root.entries({}, 200, undefined, context)).items.map(entry => `${entry.id}:${entry.kind}`);
  try {
    const observed = f.observed();
    f.harness.resume();
    await awaitWithContext(observed, context);
    const stopping = f.root.abort(context, { background: true });
    await awaitWithContext(tried.promise, context);
    const waiting = await entries();
    // Two reconnections while the machine still refuses: each starts another run of tries.
    for (let reconnection = 0; reconnection < 2; reconnection++) {
      tried = Promise.withResolvers();
      await f.harness.commit(async tx => { recordMachineReconnection(await tx.doc(ProcessExitsDoc)); }, context);
      await awaitWithContext(tried.promise, context);
    }
    refusing = false;
    await f.harness.commit(async tx => { recordMachineReconnection(await tx.doc(ProcessExitsDoc)); }, context);
    await stopping;
    expect((await f.harness.waitForTask(f.id, context)).state.outcome).toMatchObject({ status: 'aborted', reason: 'Conversation stopped' });
    expect(attempts).toBe(37);
    expect(await entries()).toEqual(waiting);
  } finally { await f.close(); }
}, 8000);

/** What a real supervisor that never ran the watched execution answers its control, as its machine's executor returns
 * it: one restarted without the process's records (`forgotten`), or one that runs another instance of the process's name
 * and no longer has this one's exit (`replaced`). */
async function supervisorAnswer(input: { requestId: string; attemptId: string; args: unknown }, kind: 'forgotten' | 'replaced'): Promise<RuntimeToolResult> {
  const rootPath = await mkdtemp(join(tmpdir(), 'process-out-of-reach-'));
  const fresh = new ProcessSupervisor(rootPath);
  await fresh.recover();
  try {
    const control = RuntimeProcArgumentsSchema.parse(input.args);
    if (control.op !== 'status' && control.op !== 'stop') throw new Error('Unexpected process control');
    if (kind === 'replaced') await fresh.request({ op: 'start', spec: { name: control.name, application: '/bin/sleep', args: ['30'], cwd: rootPath, env: {}, pty: false, persist: false, detached: false, restart: 'no' } });
    // The machine describes the execution before it controls it.
    const message = await fresh.request(DaemonRequestSchema.parse({ op: 'describe', name: control.name, instanceId: control.instanceId, restartCount: control.restartCount })).then(() => 'known', (error: unknown) => error instanceof Error ? error.message : String(error));
    return { status: 'failed', requestId: input.requestId, attemptId: input.attemptId, content: [], error: { code: 'execution', message } };
  } finally { await fresh.request({ op: 'shutdown' }); await rm(rootPath, { recursive: true, force: true }); }
}

const FORGOTTEN = 'The machine\'s supervisor no longer knows process server, so it is not running there';
const REPLACED = 'The machine\'s supervisor runs a later execution of process server and no longer has this one\'s exit, so it is not running there';
const UNADMITTED = 'This workspace holds no start of process server that the watch could control it through';
for (const [mode, reason] of [['Stop, process forgotten', FORGOTTEN], ['Stop, process replaced', REPLACED], ['Stop, machine detached', 'Machine m-1 is detached from this workspace'], ['Stop, start unadmitted', UNADMITTED], ['watch, process forgotten', FORGOTTEN], ['watch, process replaced', REPLACED]] as const) test(`a watch whose process is certainly out of reach ends instead of retrying (${mode})`, async () => {
  let controls = 0;
  const answer = async (input: { requestId: string; attemptId: string; args: unknown }): Promise<RuntimeToolResult> => {
    controls++;
    if (mode === 'Stop, machine detached') return { status: 'failed', requestId: input.requestId, attemptId: input.attemptId, content: [], error: { code: PROCESS_MACHINE_DETACHED, message: reason } };
    if (mode === 'Stop, start unadmitted') return { status: 'failed', requestId: input.requestId, attemptId: input.attemptId, content: [], error: { code: PROCESS_CONTROL_UNADMITTED, message: reason } };
    return supervisorAnswer(input, reason === REPLACED ? 'replaced' : 'forgotten');
  };
  const watching = mode.startsWith('watch');
  const f = await watched(() => watching ? { observeProcess: answer } : { stopProcess: answer });
  const context = withAbortSignal(AbortSignal.timeout(4000), BACKGROUND_CONTEXT);
  try {
    if (watching) {
      f.harness.resume();
      expect((await f.harness.waitForTask(f.id, context)).state.outcome).toEqual({ status: 'failed', error: { message: reason } });
    } else {
      const observed = f.observed();
      f.harness.resume();
      await awaitWithContext(observed, context);
      await f.root.abort(context, { background: true });
      expect((await f.harness.waitForTask(f.id, context)).state.outcome).toEqual({ status: 'aborted', reason: `Conversation stopped; ${reason}` });
      expect(f.reports).toEqual([]);
    }
    expect(controls).toBe(1);
  } finally { await f.close(); }
}, 8000);

test('a Stop confirmed at a later restart ends though the machine no longer has the earlier restarts\' exits, and tells the one it has', async () => {
  const delivered: string[] = [];
  const checked = Promise.withResolvers<void>();
  const f = await watched(supervisor => ({
    async deliverConversationEvent(event) { delivered.push(event.requestId); },
    async observeProcess(input) {
      // The stop's read of restart 0's exit: its supervisor restarted after restart 1 began and kept none of it.
      if (input.requestId.startsWith('process-stop-observation:')) return { status: 'failed', requestId: input.requestId, attemptId: input.attemptId, content: [], error: { code: 'execution', message: PROCESS_INSTANCE_REPLACED } };
      const observation = RuntimeProcArgumentsSchema.parse(input.args);
      if (observation.op !== 'status') throw new Error('Unexpected observation');
      const result = await supervisor.request(DaemonRequestSchema.parse({ ...observation, op: 'describe' }));
      checked.resolve();
      return { status: 'completed', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
    async stopProcess(input) {
      const stopped = await supervisor.request(DaemonRequestSchema.parse(input.args));
      if (stopped.op !== 'stop') throw new Error('Unexpected stop result');
      // The process restarted once on its machine before the Stop.
      return { status: 'completed', requestId: input.requestId, attemptId: input.attemptId, content: [{ type: 'text', text: JSON.stringify({ op: 'stop', daemon: { ...stopped.daemon, restartCount: 1 } }) }] };
    },
  }));
  const context = withAbortSignal(AbortSignal.timeout(4000), BACKGROUND_CONTEXT);
  try {
    f.harness.resume();
    await awaitWithContext(checked.promise, context);
    await f.root.abort(context, { background: true });
    expect((await f.harness.waitForTask(f.id, context)).state.outcome).toMatchObject({ status: 'aborted', reason: 'Conversation stopped' });
    expect(delivered).toEqual([expect.stringMatching(/^process-exited:.*:1$/u)]);
  } finally { await f.close(); }
}, 8000);
