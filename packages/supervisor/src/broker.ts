import { createServer, type Socket } from 'node:net';
import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { DaemonRequestSchema, ProcessIdentitySchema, SHUTDOWN_DEADLINE_MS, SupervisorRequestError } from './protocol.js';
import { getDaemonRuntimeDir, processIdentity, sameProcess } from './process-identity.js';
import { ProcessSupervisor } from './supervisor.js';
import { BROKER_RECORD, brokerToken } from './client.js';

const TokenSchema = z.object({ token: z.string().optional() });

/** A broker with nothing to supervise and no requests for this long exits; the next caller starts one again. */
const IDLE_EXIT_MS = 10 * 60_000;
const IDLE_CHECK_MS = 60_000;
/** Whoever ran a command asks for its end and its output within this. */
const SETTLE_MS = 10_000;
/** A broker writes `owner.json` right after creating `broker.lock` (milliseconds; seconds on a loaded machine). An
 * ownerless lock older than this belongs to a broker killed in between and is taken over. It is well inside the
 * client's `SHUTDOWN_DEADLINE_MS + 10s` respawn loop, so the acquisition that meets such a lock still succeeds. */
const OWNERLESS_LOCK_GRACE_MS = 10_000;

export async function startDaemonBrokerFromEnvironment(): Promise<void> {
  const project = process.env.GITSPACE_SUPERVISOR_PROJECT;
  if (!project) throw new Error('GITSPACE_SUPERVISOR_PROJECT is required');
  // Inside a workspace's boundary the client names the state folder, the only one the broker may write, and hands over
  // the socket it made: nothing inside can put another in its place.
  const state = process.env.GITSPACE_SUPERVISOR_STATE;
  const handedSocket = process.env.GITSPACE_SUPERVISOR_SOCKET;
  const root = state ?? process.env.GITSPACE_SUPERVISOR_DIRECTORY ?? getDaemonRuntimeDir(resolve(project));
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = join(root, 'broker.lock');
  // The launcher that handed over the socket holds this directory for this broker alone.
  if (handedSocket === 'descriptor') await rm(lock, { recursive: true, force: true });
  try { await mkdir(lock, { mode: 0o700 }); } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    // A live identity fences a competing broker. A missing, empty or unparseable identity fences only while the lock
    // is young enough to be a broker still starting; past that its broker died before committing one.
    const owner = await readFile(join(lock, 'owner.json'), 'utf8').then(text => ProcessIdentitySchema.parse(JSON.parse(text))).catch(() => null);
    if (owner ? await sameProcess(owner) : Date.now() - (await stat(lock)).mtimeMs < OWNERLESS_LOCK_GRACE_MS) throw new Error('Supervisor already running');
    await rm(lock, { recursive: true });
    await mkdir(lock, { mode: 0o700 });
  }
  const identity = await processIdentity(process.pid);
  if (!identity) throw new Error('Cannot establish supervisor process identity');
  await writeFile(join(lock, 'owner.json'), JSON.stringify(identity), { mode: 0o600 });
  // Names this directory's project for `reconcileBrokers`; it outlives the broker.
  if (state === undefined) await writeFile(join(root, BROKER_RECORD), JSON.stringify({ project: resolve(project), gitspace: process.env.GITSPACE_SUPERVISOR_OWN === '1' }), { mode: 0o600 });
  const socketPath = handedSocket ?? join(root, 'broker.sock');
  if (handedSocket === undefined) await rm(socketPath, { force: true });
  const supervisor = new ProcessSupervisor(root);
  await supervisor.recover();
  const secret = Buffer.from(process.env.GITSPACE_SUPERVISOR_TOKEN ?? await brokerToken(root));
  let lastRequestAt = Date.now();
  /** When a request that wasn't only a look last came or was answered. */
  let lastUseAt = 0;
  let stopping: Promise<Error | null> | undefined;
  /** Connections whose request has not arrived whole. */
  const unread = new Set<Socket>();
  /** Stops accepting connections, then shuts the supervisor down and removes the socket and lock, whatever the
   * shutdown's outcome. A caller connecting meanwhile is refused the connection and starts the next broker once this one
   * has exited, instead of being answered "shutting down" for as long as the shutdown takes or forever if it fails. */
  const stop = (): Promise<Error | null> => stopping ??= (async () => {
    server.close();
    clearInterval(idle);
    const deadline = Promise.withResolvers<Error>();
    const timer = setTimeout(() => deadline.resolve(new Error(`Supervisor shutdown did not finish within ${SHUTDOWN_DEADLINE_MS} ms`)), SHUTDOWN_DEADLINE_MS);
    const outcome = await Promise.race([
      supervisor.request({ op: 'shutdown' }).then(() => null, (error: unknown) => error instanceof Error ? error : new Error(String(error))),
      deadline.promise,
    ]);
    clearTimeout(timer);
    if (outcome) console.error('GitSpace supervisor shutdown failed:', outcome.message);
    // The lock goes last: a broker that takes it next listens on a new socket this one must not remove.
    if (handedSocket === undefined) await rm(socketPath, { force: true });
    await rm(lock, { recursive: true, force: true });
    // A caller whose request hasn't arrived sends it to the next broker. Closed without an answer, it couldn't tell
    // whether the request was carried out.
    const refusal = JSON.stringify({ ok: false, code: 'SHUTTING_DOWN', error: 'Supervisor is shutting down' }) + '\n';
    await Promise.all([...unread].map(socket => {
      const { promise, resolve: told } = Promise.withResolvers<void>();
      socket.once('close', () => told());
      socket.end(refusal, () => told());
      return promise;
    }));
    return outcome;
  })();
  const exitAfterStop = () => { void stop().then(() => process.exit(0)); };
  // Brokers are per project directory and outlive their callers: one whose directory is gone (a deleted checkout, a
  // test's temporary project) or that sat idle with nothing alive would otherwise run forever. Thousands of them
  // exhausted a machine's process slots.
  const idle = setInterval(() => {
    if (!existsSync(project) || (Date.now() - lastRequestAt > IDLE_EXIT_MS && !supervisor.hasLiveProcesses())) exitAfterStop();
  }, IDLE_CHECK_MS);
  const server = createServer(socket => {
    let pending = '';
    const controller = new AbortController();
    unread.add(socket);
    socket.on('close', () => { unread.delete(socket); controller.abort(); });
    socket.on('error', () => controller.abort());
    socket.setEncoding('utf8');
    socket.on('data', (data: string) => {
      lastRequestAt = Date.now();
      pending += data;
      if (pending.length > 16 * 1024 * 1024) { socket.destroy(new Error('Supervisor request too large')); return; }
      const newline = pending.indexOf('\n');
      if (newline === -1) return;
      unread.delete(socket);
      const frame = pending.slice(0, newline); pending = '';
      socket.pause();
      void (async () => {
        try {
          const message: unknown = JSON.parse(frame);
          const given = Buffer.from(TokenSchema.parse(message).token ?? '');
          if (given.length !== secret.length || !timingSafeEqual(given, secret)) throw new Error('This supervisor answers only its own workspace');
          const request = DaemonRequestSchema.parse(message);
          if (request.op === 'shutdown') {
            if (request.idle && (supervisor.hasLiveProcesses() || Date.now() - lastUseAt < SETTLE_MS)) throw new SupervisorRequestError('IN_USE', 'This supervisor is in use');
            const failure = await stop();
            socket.end(JSON.stringify(failure ? { ok: false, code: 'SUPERVISOR_FAILURE', error: failure.message } : { ok: true, value: { op: 'shutdown' } }) + '\n', () => process.exit(0));
            return;
          }
          const looks = request.op === 'list' || request.op === 'watch';
          if (!looks) lastUseAt = Date.now();
          try { socket.end(JSON.stringify({ ok: true, value: await supervisor.request(request, controller.signal) }) + '\n'); }
          finally { if (!looks) lastUseAt = Date.now(); }
        } catch (error) { socket.end(JSON.stringify({ ok: false, code: error instanceof SupervisorRequestError ? error.code : 'SUPERVISOR_FAILURE', error: error instanceof Error ? error.message : String(error) }) + '\n'); }
      })();
    });
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  if (handedSocket === 'descriptor') server.listen({ fd: 3 }, () => listening.resolve());
  else server.listen(socketPath, () => listening.resolve());
  await listening.promise;
  if (handedSocket !== 'descriptor') await chmod(socketPath, 0o600);
  console.log(`GitSpace supervisor ready: ${socketPath}`);
  process.on('SIGTERM', exitAfterStop);
  process.on('SIGINT', exitAfterStop);
}
