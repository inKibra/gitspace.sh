import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { daemonClientForProject } from '../src/client.js';
import { reconcileBrokers } from '../src/reconcile.js';
import { getDaemonRuntimeDir } from '../src/process-identity.js';
import { DAEMON_BROKER_WORKER_ARG, ProcessIdentitySchema, type DaemonStartSpec } from '../src/protocol.js';

const sleeper = (cwd: string): DaemonStartSpec => ({ name: 'dev-server', application: '/bin/sh', args: ['-c', 'exec sleep 300'], env: {}, cwd, pty: false, restart: 'no', persist: true, detached: false });
const running = (pid: number | null | undefined) => pid != null && existsSync(`/proc/${pid}`);

test('a machine start keeps brokers running processes, ends idle ones, stops those of deleted projects and prunes the rest', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gitspace-reconcile-'));
  process.env.GITSPACE_SUPERVISOR_HOME = join(base, 'home');
  const [busy, idle, deleted, legacy] = ['busy', 'idle', 'deleted', 'legacy'].map(name => join(base, name));
  for (const project of [busy!, idle!, deleted!, legacy!]) await mkdir(project);
  const busyClient = await daemonClientForProject(busy!);
  try {
    const kept = await busyClient.request({ op: 'start', spec: sleeper(busy!) });
    await daemonClientForProject(idle!);
    // A broker started before brokers recorded their project.
    await daemonClientForProject(legacy!);
    await rm(join(getDaemonRuntimeDir(legacy!), 'broker.json'));
    const doomed = await (await daemonClientForProject(deleted!)).request({ op: 'start', spec: sleeper(deleted!) });
    if (kept.op !== 'start' || doomed.op !== 'start') throw new Error('Unexpected start response');
    await rm(deleted!, { recursive: true });
    const stale = join(process.env.GITSPACE_SUPERVISOR_HOME, 'stale');
    await mkdir(stale);
    await writeFile(join(stale, 'broker.json'), JSON.stringify({ project: join(base, 'gone') }));

    const outcomes = await reconcileBrokers();
    expect(Object.fromEntries(outcomes.map(item => [item.project ?? item.directory, [item.outcome, item.live]]))).toEqual({
      [busy!]: ['captured', ['dev-server']],
      [idle!]: ['shut-down', []],
      [deleted!]: ['stopped', ['dev-server']],
      [join(base, 'gone')]: ['pruned', []],
      [getDaemonRuntimeDir(legacy!)]: ['shut-down', []],
    });
    expect(running(kept.daemon.pid)).toBe(true);
    // The broker and the stopped process are separate OS processes: their exit is observed, not driven by a clock.
    for (let wait = 0; wait < 50 && (running(doomed.daemon.pid) || [idle!, legacy!].some(project => existsSync(join(getDaemonRuntimeDir(project), 'broker.sock')))); wait += 1) await Bun.sleep(100);
    expect(running(doomed.daemon.pid)).toBe(false);
    for (const project of [idle!, legacy!]) expect(existsSync(join(getDaemonRuntimeDir(project), 'broker.sock'))).toBe(false);
    expect(existsSync(stale)).toBe(false);
  } finally {
    await busyClient.request({ op: 'stop', name: 'dev-server' }).catch(() => null);
    await busyClient.request({ op: 'shutdown' }).catch(() => null);
    await rm(base, { recursive: true, force: true });
  }
}, 30_000);

test('a request after its broker exited (idle or reconciled) starts a new broker instead of failing', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gitspace-broker-gone-'));
  process.env.GITSPACE_SUPERVISOR_HOME = join(base, 'home');
  const project = join(base, 'project');
  await mkdir(project);
  const client = await daemonClientForProject(project);
  try {
    await client.request({ op: 'shutdown' });
    const socket = join(getDaemonRuntimeDir(project), 'broker.sock');
    // The broker is a separate OS process: its exit is observed, not driven by a clock.
    for (let wait = 0; wait < 50 && existsSync(socket); wait += 1) await Bun.sleep(100);
    expect(existsSync(socket)).toBe(false);
    expect((await client.request({ op: 'list' })).op).toBe('list');
    expect(existsSync(socket)).toBe(true);
  } finally {
    await (await daemonClientForProject(project)).request({ op: 'shutdown' }).catch(() => null);
    await rm(base, { recursive: true, force: true });
  }
}, 30_000);

test('a broker that ends tells a caller whose request has not arrived, instead of closing on it', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gitspace-broker-unread-'));
  process.env.GITSPACE_SUPERVISOR_HOME = join(base, 'home');
  const project = join(base, 'project');
  await mkdir(project);
  const client = await daemonClientForProject(project);
  try {
    const quiet = createConnection(join(getDaemonRuntimeDir(project), 'broker.sock'));
    await once(quiet, 'connect');
    const answered = once(quiet, 'data');
    // Connections are accepted in order: once this one is answered, the broker holds the quiet one.
    await client.request({ op: 'list' });
    await client.request({ op: 'shutdown' });
    expect(JSON.parse(String((await answered)[0]))).toMatchObject({ ok: false, code: 'SHUTTING_DOWN' });
  } finally { await rm(base, { recursive: true, force: true }); }
}, 10_000);

test('a broker asked to end when idle ends unless something runs there or was just used', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gitspace-broker-idle-'));
  process.env.GITSPACE_SUPERVISOR_HOME = join(base, 'home');
  const project = join(base, 'project');
  await mkdir(project);
  const client = await daemonClientForProject(project);
  try {
    await client.request({ op: 'start', spec: sleeper(project) });
    await expect(client.request({ op: 'shutdown', idle: true })).rejects.toThrow('in use');
    await client.request({ op: 'stop', name: 'dev-server' });
    // Whoever ran it may still ask how it ended.
    await expect(client.request({ op: 'shutdown', idle: true })).rejects.toThrow('in use');
    expect(await client.request({ op: 'describe', name: 'dev-server' })).toMatchObject({ daemon: { state: 'exited' } });
    await client.request({ op: 'shutdown' });
    // Looking is no use: this one was only asked what it runs.
    const next = await daemonClientForProject(project);
    await next.request({ op: 'list' });
    expect(await next.request({ op: 'shutdown', idle: true })).toEqual({ op: 'shutdown' });
  } finally { await rm(base, { recursive: true, force: true }); }
}, 30_000);

test('a request that reaches a broker while it ends goes to the next one', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gitspace-broker-ending-'));
  process.env.GITSPACE_SUPERVISOR_HOME = join(base, 'home');
  const project = join(base, 'project'), socket = join(getDaemonRuntimeDir(project), 'broker.sock');
  await mkdir(project);
  const client = await daemonClientForProject(project);
  await client.request({ op: 'shutdown' });
  await rm(socket, { force: true });
  // Stands where the ended one was, and answers as a broker does once its shutdown began.
  const ending = createServer(connection => connection.once('data', () => {
    ending.close();
    connection.end(`${JSON.stringify({ ok: false, code: 'SHUTTING_DOWN', error: 'Supervisor is shutting down' })}\n`);
  }));
  await once(ending.listen(socket), 'listening');
  try { expect((await client.request({ op: 'list' })).op).toBe('list'); }
  finally {
    await (await daemonClientForProject(project)).request({ op: 'shutdown' }).catch(() => null);
    await rm(base, { recursive: true, force: true });
  }
}, 30_000);

test('a broker whose shutdown fails exits, and the next request reaches a new broker instead of being refused', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gitspace-broker-stuck-'));
  process.env.GITSPACE_SUPERVISOR_HOME = join(base, 'home');
  const project = join(base, 'project');
  await mkdir(project);
  const orphan = join(base, 'orphan.pid');
  const client = await daemonClientForProject(project);
  try {
    // The shell exits at once; its setsid child keeps the output pipe open, so the shutdown cannot confirm the exit.
    await client.request({ op: 'start', spec: { ...sleeper(project), name: 'leaky', args: ['-c', `setsid sh -c 'echo $$ > ${orphan}; exec sleep 300' &`] } });
    const owner = ProcessIdentitySchema.parse(JSON.parse(await readFile(join(getDaemonRuntimeDir(project), 'broker.lock', 'owner.json'), 'utf8')));
    await expect(client.request({ op: 'shutdown' })).rejects.toThrow('Process exit stream did not close after termination');
    expect((await client.request({ op: 'watch', timeoutMs: 1 })).op).toBe('watch');
    expect(running(owner.pid)).toBe(false);
  } finally {
    const pid = Number(await readFile(orphan, 'utf8').catch(() => '0'));
    if (pid > 0) process.kill(pid, 'SIGKILL');
    await (await daemonClientForProject(project)).request({ op: 'shutdown' }).catch(() => null);
    await rm(base, { recursive: true, force: true });
  }
}, 60_000);

test('a broker lock left without an owner record is taken over once past the start-up grace, and fences before it', async () => {
  const base = await mkdtemp(join(tmpdir(), 'gitspace-broker-ownerless-'));
  process.env.GITSPACE_SUPERVISOR_HOME = join(base, 'home');
  // A broker killed between creating the lock and writing its identity leaves no owner.json, or an empty one.
  const leaveLock = async (name: string, owner: string | null, ageSeconds: number) => {
    const project = join(base, name);
    await mkdir(project);
    const lock = join(getDaemonRuntimeDir(project), 'broker.lock');
    await mkdir(lock, { recursive: true });
    if (owner !== null) await writeFile(join(lock, 'owner.json'), owner);
    const at = Date.now() / 1000 - ageSeconds;
    await utimes(lock, at, at);
    return project;
  };
  const missing = await leaveLock('missing', null, 60);
  const empty = await leaveLock('empty', '', 60);
  const young = await leaveLock('young', '', 0);
  try {
    for (const project of [missing, empty]) expect((await (await daemonClientForProject(project)).request({ op: 'list' })).op).toBe('list');
    const broker = Bun.spawn([process.execPath, fileURLToPath(new URL('../src/entry.ts', import.meta.url)), DAEMON_BROKER_WORKER_ARG], { env: { ...process.env, GITSPACE_SUPERVISOR_PROJECT: young }, stdout: 'ignore', stderr: 'pipe' });
    expect(await broker.exited).not.toBe(0);
    expect(await new Response(broker.stderr).text()).toContain('Supervisor already running');
    expect(existsSync(join(getDaemonRuntimeDir(young), 'broker.sock'))).toBe(false);
  } finally {
    for (const project of [missing, empty]) await (await daemonClientForProject(project)).request({ op: 'shutdown' }).catch(() => null);
    await rm(base, { recursive: true, force: true });
  }
}, 60_000);

test('a broker answers only callers that bring its directory\'s secret', async () => {
  const project = await mkdtemp(join(tmpdir(), 'gitspace-broker-secret-'));
  const client = await daemonClientForProject(project);
  try {
    expect((await client.request({ op: 'list' })).op).toBe('list');
    const ask = async (request: Record<string, unknown>) => {
      const answered = Promise.withResolvers<string>();
      const socket = createConnection(join(client.runtimeDir, 'broker.sock'), () => socket.write(`${JSON.stringify(request)}\n`));
      socket.once('data', data => { answered.resolve(String(data)); socket.destroy(); });
      socket.once('error', answered.reject);
      return answered.promise;
    };
    expect(await ask({ op: 'list' })).toContain('answers only its own workspace');
    expect(await ask({ op: 'list', token: 'guessed' })).toContain('answers only its own workspace');
    expect((await stat(join(client.runtimeDir, 'token'))).mode & 0o777).toBe(0o600);
  } finally {
    await client.request({ op: 'shutdown' }).catch(() => null);
    await rm(project, { recursive: true, force: true });
  }
});
