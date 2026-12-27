import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { RuntimeAttachmentSchema, RuntimeToolResultSchema } from '@gitspace/protocol-runtime';
import { MachineExecutor } from './executor.js';
import { ExecutorJournal } from './journal.js';
import { runBashCommand, type MachineToolOptions } from './tools.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'executor-replay-'));
  directories.push(root);
  const journal = new ExecutorJournal(join(root, 'journal.sqlite'));
  const secret = Buffer.from('s'.repeat(32)).toString('base64url');
  // Two workspaces' checkouts on one machine.
  for (const name of ['a', 'b']) journal.installAttachment({
    attachment: RuntimeAttachmentSchema.parse({
      projectId: 'project-a', workspaceId: `workspace-${name}`, attachmentId: `attachment-${name}`, machineId: 'machine-a', generation: 1,
      checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['bash'], updatedAt: new Date().toISOString(), online: true, failure: null,
    }),
    rootPath: root, executionSecret: secret, prerequisitesComplete: true,
  });
  let runs = 0;
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  // Like the supervisor's runner, a command stops when its signal is cancelled.
  const tools: MachineToolOptions = { environmentRevision: async () => null, runCommand: async command => {
    runs += 1;
    started.resolve();
    const cancelled = Promise.withResolvers<never>();
    command.signal.addEventListener('abort', () => cancelled.reject(new Error('Command canceled; process tree stopped')), { once: true });
    await Promise.race([release.promise, cancelled.promise]);
    return { exitCode: 0, output: `run ${runs}` };
  } };
  const order = { started: Promise.withResolvers<void>(), placed: Promise.withResolvers<void>() };
  const executor = new MachineExecutor({ ...tools, machineId: 'machine-a', journal, operations: {
    bash: (dispatch, local, signal) => runBashCommand(dispatch, local, signal, tools),
    mcp_invoke: async () => { order.started.resolve(); await order.placed.promise; return [{ type: 'text', text: 'Order placed' }]; },
  } });
  const dispatch = (attemptId: string, command: string, workspace = 'a') => JSON.stringify({
    version: 1, projectId: 'project-a', workspaceId: `workspace-${workspace}`, machineId: 'machine-a', attachmentId: `attachment-${workspace}`, generation: 1,
    conversationId: 'conversation-a', conversationKind: 'main', taskId: 'task-a', requestId: 'request-a', attemptId,
    tool: 'bash', args: { command }, replay: 'unsafe', deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const send = (body: string, signal?: AbortSignal) => executor.fetch(new Request('http://machine/runtime/execute', {
    method: 'POST', body, signal, headers: { 'x-gitspace-execution-signature': createHmac('sha256', Buffer.from(secret, 'base64url')).update(body).digest('base64url') },
  }));
  return { send, dispatch, release, order, started: started.promise, runs: () => runs, journal, settle: (ms: number) => executor.settle(ms) };
}

test('a command sent again after its reply was lost runs once and answers with its result', async () => {
  const { send, dispatch, release, runs, journal } = await fixture();
  const body = dispatch('attempt-a', 'echo hi');
  const first = send(body);
  const resent = send(body);
  release.resolve();
  const [original, again] = await Promise.all([first, resent]);
  const expected = RuntimeToolResultSchema.parse({ requestId: 'request-a', attemptId: 'attempt-a', status: 'completed', content: [{ type: 'text', text: 'Exit code: 0\nrun 1' }] });
  expect(RuntimeToolResultSchema.parse(await original.json())).toEqual(expected);
  expect(RuntimeToolResultSchema.parse(await again.json())).toEqual(expected);
  // Sent once more after it finished: the stored result, not a second run.
  expect(RuntimeToolResultSchema.parse(await (await send(body)).json())).toEqual(expected);
  expect(runs()).toBe(1);
  // A different command reusing the attempt id is refused rather than answered with another command's result.
  expect((await send(dispatch('attempt-a', 'rm -rf .'))).status).toBe(409);
  journal.close();
});

test('a command outlives the request that sent it: sent again, it answers with the result of its one run', async () => {
  const { send, dispatch, release, started, runs, journal } = await fixture();
  const body = dispatch('attempt-long', 'make build');
  const request = new AbortController();
  const first = send(body, request.signal);
  await started;
  // The relay drops the request (a 300 s client timeout, a reconnect) while the command runs.
  request.abort();
  const resent = send(body);
  release.resolve();
  const expected = RuntimeToolResultSchema.parse({ requestId: 'request-a', attemptId: 'attempt-long', status: 'completed', content: [{ type: 'text', text: 'Exit code: 0\nrun 1' }] });
  expect(RuntimeToolResultSchema.parse(await (await resent).json())).toEqual(expected);
  expect(RuntimeToolResultSchema.parse(await (await first).json())).toEqual(expected);
  expect(runs()).toBe(1);
  journal.close();
});

test("two workspaces' commands with the same attempt id both run and each replays its own result", async () => {
  const { send, dispatch, release, runs, journal } = await fixture();
  release.resolve();
  // Attempt ids are `tool:<pi task id>`, and each workspace counts its tasks from 1.
  const a = dispatch('tool:3620', 'echo from a', 'a'), b = dispatch('tool:3620', 'echo from b', 'b');
  const first = RuntimeToolResultSchema.parse(await (await send(a)).json());
  const second = await send(b);
  expect(second.status).toBe(200);
  expect(RuntimeToolResultSchema.parse(await second.json()).content).toEqual([{ type: 'text', text: 'Exit code: 0\nrun 2' }]);
  expect(RuntimeToolResultSchema.parse(await (await send(a)).json())).toEqual(first);
  expect(runs()).toBe(2);
  journal.close();
});

test('before a stop, a call the next process could not pick up is waited for and a command is not', async () => {
  const { send, dispatch, release, order, started, journal, settle } = await fixture();
  const command = send(dispatch('attempt-command', 'make build'));
  await started;
  // Only the command runs: nothing to wait for.
  await settle(60_000);
  const call = send(JSON.stringify({ ...JSON.parse(dispatch('attempt-call', '')), tool: 'mcp_invoke', args: {} }));
  await order.started.promise;
  expect(journal.startedExecution('attachment-a', 'attempt-call')).toBeString();
  const happened: string[] = [];
  const waited = settle(60_000).then(() => { happened.push('stopped waiting'); });
  // Given up on, a call that never ends holds no stop.
  await settle(1);
  happened.push('still running');
  order.placed.resolve();
  await waited;
  expect(happened).toEqual(['still running', 'stopped waiting']);
  // Its result is saved by then, in place of the record that it had started.
  expect(journal.executionResult('attachment-a', 'attempt-call')?.result.status).toBe('completed');
  expect(journal.startedExecution('attachment-a', 'attempt-call')).toBeNull();
  release.resolve();
  await Promise.all([command, call]);
  journal.close();
});
