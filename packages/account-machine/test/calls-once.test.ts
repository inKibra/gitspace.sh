import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { statSync, watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import { scriptFileHash } from '@gitspace/protocol/script-files';
import { RuntimeToolDispatchSchema, RuntimeToolResultSchema, browserBase64, signRuntimeBrowserAuthorityCertificate, signRuntimeBrowserAuthorization, type RuntimeToolResult } from '@gitspace/protocol-runtime';
import { applicable, launchers, removeBoundaryFixtures } from './boundary-fixture.js';

/** A call a machine was asked to make is made at most once, whenever its process ends, and is never reported as failed
 * or refused when it may have happened. Each case kills a real machine process (`calls-once-machine.ts`) at one point,
 * starts another on the same records and sends the same call again, as the cloud does. */

const MACHINE = join(import.meta.dir, 'calls-once-machine.ts');

afterAll(removeBoundaryFixtures);

/** `confined`: commands start in the machine's sandbox, and leave their effects in the checkout, all they can write.
 * Its root is not in /tmp, which the sandbox replaces. */
async function shop(confined = false) {
  const root = await realpath(await mkdtemp(confined ? join(homedir(), '.gsc-') : join(tmpdir(), 'gitspace-calls-once-')));
  const checkout = join(root, 'spaces', 'project', 'workspace'), effects = join(confined ? checkout : root, 'effects');
  await mkdir(join(checkout, '.gitspace', 'lifecycle', 'workspace', 'materialize'), { recursive: true });
  for (const folder of ['home', 'tmp', 'supervisor']) await mkdir(join(root, folder));
  await writeFile(join(checkout, '.gitspace', 'lifecycle', 'workspace', 'materialize', '01-main.sh'), 'echo "set up" >> "$EFFECTS"\n');
  await writeFile(join(checkout, 'menu.txt'), 'bread\n');
  await writeFile(effects, '');
  // Nothing of the person running the tests: neither their home nor their supervisor.
  const env = { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), GITSPACE_SUPERVISOR_HOME: join(root, 'supervisor'), CALLS_ONCE_ROOT: root, ...confined && { CALLS_ONCE_LAUNCHERS: launchers } };
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=Maya', '-c', 'user.email=maya@example.invalid', 'commit', '-q', '-m', 'Storefront']]) {
    if (Bun.spawnSync(['git', ...args], { cwd: checkout, env }).exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  }
  const running = new Set<Bun.Subprocess>();
  const close = async () => {
    for (const child of running) { child.kill('SIGKILL'); await child.exited; }
    await Bun.spawn([process.execPath, MACHINE], { env: { ...env, CALLS_ONCE_END: 'shutdown' }, stdout: 'ignore', stderr: 'ignore' }).exited;
    await Bun.spawn(['chmod', '-R', 'u+w', root]).exited;
    await rm(root, { recursive: true, force: true });
  };
  /** Starts the machine; with `end` it kills itself at that point. */
  const start = async (end = '') => {
    const child = Bun.spawn([process.execPath, MACHINE], { env: { ...env, CALLS_ONCE_END: end }, stdout: 'pipe', stderr: 'pipe' });
    running.add(child);
    const problems = new Response(child.stderr).text();
    const reader = child.stdout.getReader(), decoder = new TextDecoder();
    let said = '', port: string | undefined;
    while (port === undefined) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`The machine did not start: ${said}${await problems}`);
      said += decoder.decode(value, { stream: true });
      port = /^ready (\d+)$/mu.exec(said)?.[1];
    }
    void (async () => { while (!(await reader.read()).done); })();
    return {
      child,
      /** What the machine answers, or null when it ended first. */
      send: async (body: string): Promise<{ status: number; result: RuntimeToolResult | null } | null> => {
        const { tool } = RuntimeToolDispatchSchema.parse(JSON.parse(body));
        const signature = createHmac('sha256', Buffer.from('c2VjcmV0', 'base64url')).update(body).digest('base64url');
        const response = await fetch(`http://127.0.0.1:${port}/runtime/execute`, { method: 'POST', body, headers: { 'x-gitspace-execution-signature': signature, 'x-tool': tool } }).catch(() => null);
        if (!response) return null;
        const answer = RuntimeToolResultSchema.safeParse(await response.json().catch(() => null));
        return { status: response.status, result: answer.success ? answer.data : null };
      },
    };
  };
  const happened = async () => (await readFile(effects, 'utf8')).split('\n').filter(Boolean).length;
  /** Resolves once a file there is not empty. */
  const written = async (path: string) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const look = () => { if (statSync(path).size) resolve(); };
    const watcher = watch(path, look);
    look();
    try { await promise; } finally { watcher.close(); }
  };
  return { root, effects, start, happened, written, go: () => writeFile(join(dirname(effects), 'go'), ''), [Symbol.asyncDispose]: close };
}

const deadlineAt = () => new Date(Date.now() + 60_000).toISOString();
const scope = { projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 0, conversationId: 'conversation', taskId: 'task', requestId: 'call', attemptId: 'call' };
const call = (tool: string, args: object, extra: object = {}) => JSON.stringify({ version: 1, ...scope, conversationKind: 'main', tool, args, replay: 'unsafe', deadlineAt: deadlineAt(), ...extra });

/** The calls, in a shop with `effects` to write to. A command and a script go on until the shop's `go` is there. */
const held = (effects: string) => `while [ ! -e ${dirname(effects)}/go ]; do sleep 0.05; done`;
const command = async (effects: string) => call('bash', { command: `echo ran >> ${effects}; echo rolls >> menu.txt; ${held(effects)}; echo done` });
/** It changes a file its approval names, as a script may once it runs. */
const script = async (effects: string, prompts?: object[]) => {
  const body = `echo rolls >> menu.txt\necho ran >> ${effects}\n${held(effects)}\necho done`;
  const files = [{ path: 'menu.txt', hash: await scriptFileHash(new TextEncoder().encode('bread\n')) }];
  return call('script', { runId: 'run', scriptId: 'script', name: 'restock', n: 1, contentHash: await scriptContentHash(body), body, inputs: {}, files, ...prompts && { prompts } });
};
const order = async () => call('mcp_invoke', { connectionId: 'orders', name: 'place', arguments: {} });
const browse = async () => {
  const [keys, authority] = [await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']), await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])];
  const issuedAt = new Date().toISOString(), expiresAt = deadlineAt();
  const certificate = await signRuntimeBrowserAuthorityCertificate({ accountId: 'account', projectId: 'project', workspaceId: 'workspace', publicKey: browserBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))), issuedAt, expiresAt }, authority.privateKey);
  const authorization = await signRuntimeBrowserAuthorization({ scope, issuedAt, expiresAt, dispatch: { version: 1, tool: 'browser', deadlineAt: expiresAt, replay: 'unsafe' }, command: { type: 'tabs', groupId: '00000000-0000-4000-8000-000000000001' } }, keys.privateKey, certificate);
  return call('browser', { action: 'tabs', source: 'relay' }, { deadlineAt: expiresAt, browserAuthorization: authorization });
};
const setUp = async () => call('lifecycle', { runId: 'setup', phase: 'workspace/materialize', deadlineAt: deadlineAt(), rerun: true });

const MAY_HAVE_HAPPENED = 'GitSpace on machine machine restarted during this call, so its result is lost. The call may have happened. Check whether it did before you make it again.';
const textOf = (result: RuntimeToolResult | null | undefined) => result?.content.map(item => item.type === 'text' ? item.text : '').join('');

/** Each kind of call, what its result says, and for each point its machine can end at how often it happened in the end
 * and whether the agent reads its result (`answer`) or that it may have happened (`maybe`). `before`: nothing says it
 * started. `preparing`: a command's environment is still being put together. `started`: recorded, no effect yet.
 * `during`: with its effect. `after`: its result is not saved yet. `saved`: its result is. `sync`: in the sync after a
 * command. */
interface Kind { name: string; make(effects: string): Promise<string>; says: string; process: boolean; points: Record<string, [times: number, reads: 'answer' | 'maybe']> }
const KINDS: Kind[] = [
  { name: 'a command', make: command, says: 'Exit code: 0\ndone\n', process: true, points: { preparing: [1, 'answer'], before: [1, 'answer'], started: [0, 'maybe'], during: [1, 'answer'], after: [1, 'maybe'], saved: [1, 'answer'], sync: [1, 'answer'] } },
  { name: 'an approved script', make: script, says: 'Exit code: 0\ndone\n', process: true, points: { preparing: [1, 'answer'], before: [1, 'answer'], started: [0, 'maybe'], during: [1, 'answer'], after: [1, 'maybe'], saved: [1, 'answer'] } },
  { name: 'an MCP call', make: order, says: 'Order placed', process: false, points: { before: [1, 'answer'], started: [0, 'maybe'], during: [1, 'maybe'], after: [1, 'maybe'], saved: [1, 'answer'] } },
  { name: 'a browser action', make: browse, says: 'Crumb & Co', process: false, points: { before: [1, 'answer'], started: [0, 'maybe'], during: [1, 'maybe'], after: [1, 'maybe'], saved: [1, 'answer'] } },
];
const CASES = KINDS.flatMap(({ points, ...kind }) => Object.entries(points).flatMap(([point, [times, reads]]) => [false, ...kind.process && applicable ? [true] : []].map(confined => ({ ...kind, point, times, reads, confined }))));
for (const { name, make, says, process: keeps, point, times, reads, confined } of CASES) {
  test.concurrent(`${name}${confined ? ' in the sandbox' : ''} whose machine ends at "${point}" happens ${times ? 'once' : 'not at all'}, and the agent reads ${reads === 'answer' ? 'its result' : 'that it may have happened'}`, async () => {
    await using place = await shop(confined);
    const { start, happened, written, effects, go } = place;
    // A process of its own outlives the machine, so the machine is ended from outside while that process runs.
    const running = keeps && point === 'during', body = await make(effects);
    if (!running) await go();
    const first = await start(running ? '' : point), lost = first.send(body);
    if (running) { await written(effects); first.child.kill('SIGKILL'); }
    await first.child.exited;
    expect(await lost).toBeNull();
    const second = await start(), answering = second.send(body);
    await go();
    const answer = await answering;
    expect(answer?.status).toBe(200);
    if (reads === 'answer') { expect(answer?.result?.status).toBe('completed'); expect(textOf(answer?.result)).toContain(says); }
    else expect(answer?.result).toEqual({ requestId: 'call', attemptId: 'call', status: 'interrupted', content: [{ type: 'text', text: MAY_HAVE_HAPPENED }] });
    // However often it is asked again, of this process or the next.
    expect((await second.send(body))?.result).toEqual(answer?.result);
    second.child.kill('SIGKILL'); await second.child.exited;
    expect((await (await start()).send(body))?.result).toEqual(answer?.result);
    expect(await happened()).toBe(times);
  }, 60_000);
}

// The cloud records the run before its scripts start, and answers with that run however often it is asked.
for (const point of ['before', 'during', 'after', 'saved']) test.concurrent(`a lifecycle step whose machine ends at "${point}" runs once, and the agent reads that run`, async () => {
  await using place = await shop();
  const { start, happened, written, effects } = place;
  const body = await setUp(), first = await start(point);
  void first.send(body);
  await first.child.exited;
  // Ended as its run was accepted, the machine may not have come to its scripts, and that run is not started again.
  const ran = await happened();
  for (let asked = 0; asked < 2; asked++) {
    const next = await start(), answer = await next.send(body);
    expect(answer?.result?.status).toBe('completed');
    expect(textOf(answer?.result)).toContain('"id":"setup"');
    if (point === 'before') await written(effects);
    next.child.kill('SIGKILL'); await next.child.exited;
  }
  expect(await happened()).toBe(point === 'before' ? 1 : ran);
  expect(ran).toBeLessThanOrEqual(1);
}, 60_000);

test.skipIf(!applicable)('a command the sandbox can’t be put around has failed, and is not said to have maybe happened', async () => {
  await using place = await shop(true);
  const { start, happened, effects, go } = place;
  await go();
  const machine = await start('refused');
  expect((await machine.send(await command(effects)))?.result?.status).toBe('completed');
  const { result } = await machine.send(call('bash', { command: `echo ran >> ${effects}` }, { requestId: 'next', attemptId: 'next' })) ?? {};
  expect(result).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('The workspace’s folder is gone') } });
  expect(await happened()).toBe(1);
}, 60_000);

test.skipIf(!applicable)('a command whose machine ends while the sandbox is put around it runs once, and the agent reads its result', async () => {
  await using place = await shop(true);
  const { start, happened, effects, go } = place;
  await go();
  const machine = await start('confining');
  await machine.send(await command(effects));
  const next = call('bash', { command: `echo ran >> ${effects}` }, { requestId: 'next', attemptId: 'next' });
  expect(await machine.send(next)).toBeNull();
  await machine.child.exited;
  expect((await (await start()).send(next))?.result?.status).toBe('completed');
  expect(await happened()).toBe(2);
}, 60_000);

test.concurrent('a command that ended while no machine ran answers with its result and is not started again', async () => {
  await using place = await shop();
  const { root, start, happened, written, effects, go } = place;
  const ended = join(root, 'ended');
  await writeFile(ended, '');
  const body = call('bash', { command: `echo ran >> ${effects}; ${held(effects)}; echo done; echo ended >> ${ended}` }), first = await start();
  void first.send(body);
  await written(effects); first.child.kill('SIGKILL'); await first.child.exited;
  await go(); await written(ended);
  const answer = await (await start()).send(body);
  expect([answer?.result?.status, textOf(answer?.result), await happened()]).toEqual(['completed', 'Exit code: 0\ndone\n', 1]);
}, 60_000);

test.concurrent('a script a person was asked in is picked up without its output, which could hold their answer', async () => {
  await using place = await shop();
  const { start, happened, written, effects, go } = place;
  const body = await script(effects, [{ name: 'CODE', kind: 'code' }]), first = await start();
  void first.send(body);
  await written(effects); first.child.kill('SIGKILL'); await first.child.exited;
  await go();
  const text = textOf((await (await start()).send(body))?.result);
  expect(text).toContain('Exit code: 0\n[Output left out: GitSpace restarted during this run');
  expect(text).not.toContain('done');
  expect(await happened()).toBe(1);
}, 60_000);

test.concurrent('a machine that is told to stop answers the MCP call it is making first', async () => {
  await using place = await shop();
  const { start, happened, written, effects } = place;
  const body = await order(), first = await start('told to stop'), answer = first.send(body);
  await written(effects); first.child.kill('SIGTERM');
  expect(textOf((await answer)?.result)).toBe('Order placed');
  await first.child.exited;
  expect(textOf((await (await start()).send(body))?.result)).toBe('Order placed');
  expect(await happened()).toBe(1);
}, 60_000);

test.concurrent('a script that ran while the machine was away is not reported as failed when its secrets can no longer be asked for', async () => {
  await using place = await shop();
  const { start, happened, written, effects, go } = place;
  const body = await script(effects), first = await start();
  void first.send(body);
  await written(effects); first.child.kill('SIGKILL'); await first.child.exited;
  await go();
  const answer = await (await start('account away')).send(body);
  expect([answer?.result?.status, textOf(answer?.result), await happened()]).toEqual(['interrupted', MAY_HAVE_HAPPENED, 1]);
}, 60_000);

test.concurrent('a command an older release ran and left no record of is known by its process, and not started again', async () => {
  await using place = await shop();
  const { root, start, happened, effects, go } = place;
  await go();
  const body = await command(effects), first = await start('after');
  await first.send(body); await first.child.exited;
  using journal = new Database(join(root, 'runtime', 'executor', 'attempts.sqlite'));
  journal.run('DROP TABLE executor_started');
  const answer = await (await start()).send(body);
  expect([answer?.result?.status, textOf(answer?.result), await happened()]).toEqual(['interrupted', MAY_HAVE_HAPPENED, 1]);
}, 60_000);

test.concurrent('another call under the id of one that had started is refused', async () => {
  await using place = await shop();
  const { start, happened } = place;
  const first = await start('during');
  await first.send(await order()); await first.child.exited;
  expect((await (await start()).send(call('mcp_invoke', { connectionId: 'orders', name: 'cancel', arguments: {} })))?.status).toBe(409);
  expect(await happened()).toBe(1);
}, 60_000);
