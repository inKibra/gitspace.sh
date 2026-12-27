import { createConnection } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { BrokerReplySchema, DAEMON_BROKER_WORKER_ARG, ProcessIdentitySchema, SHUTDOWN_DEADLINE_MS, SupervisorRequestError, type DaemonRequest, type DaemonResponse } from './protocol.js';
import { getDaemonRuntimeDir, processIdentity, sameProcess, signalIdentity, supervisorHome } from './process-identity.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { BoundaryStrengthSchema, CommandSandboxRefusal, commandSandbox } from './command-sandbox.js';

/** A broker's record in its runtime directory, written by whoever starts it. `gitspace`: it runs GitSpace's own work,
 * outside any boundary. `boundary`: the digest of the one it runs inside, `strength` how much that keeps in, and
 * `launcher` the process that holds it. */
export const BROKER_RECORD = 'broker.json';
export const BrokerRecordSchema = z.object({ project: z.string(), gitspace: z.boolean().optional(), boundary: z.string().optional(), strength: BoundaryStrengthSchema.optional(), launcher: ProcessIdentitySchema.nullable().optional() });
export type BrokerRecord = z.infer<typeof BrokerRecordSchema>;
export const readBrokerRecord = (directory: string): Promise<BrokerRecord | null> =>
  readFile(join(directory, BROKER_RECORD), 'utf8').then(text => BrokerRecordSchema.parse(JSON.parse(text))).catch(() => null);

/** The secret a broker's callers send with each request, in its runtime directory. Commands in a boundary see no other
 * broker's directory; without one, only the machine's user can read it. */
const BROKER_TOKEN = 'token';
/** The secret of the broker in `directory`, made when it has none. It stays with the directory, so callers that hold a
 * client keep it across brokers. The file appears with its content: a caller may read it while it is being made. */
export async function brokerToken(directory: string): Promise<string> {
  const file = join(directory, BROKER_TOKEN);
  const made = `${file}.${randomUUID()}`;
  await writeFile(made, crypto.getRandomValues(Buffer.alloc(32)).toString('base64url'), { flag: 'wx', mode: 0o600 });
  try { await link(made, file); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
  finally { await rm(made, { force: true }); }
  return readFile(file, 'utf8');
}

const FINISHED = ['exited', 'failed'];
/** The launcher's exit when another broker holds the directory's lock. */
const LOCKED = 75;

/** A broker exits after sitting idle, so a socket that existed may be gone by the next request, or its broker about to
 * be. */
const brokerGone = (error: unknown) => error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED' || error.code === 'SHUTTING_DOWN');
/** The socket of a broker inside a boundary is there before the broker: a connection waiting for one that ended is
 * reset, or closed without an answer. Whether the broker had read the request is not known. */
const brokerReset = (error: unknown) => error instanceof Error && 'code' in error && (error.code === 'ECONNRESET' || error.code === 'EPIPE');
/** Requests to the broker whose runtime directory is `runtimeDir` (`getDaemonRuntimeDir(project)`). With `reacquire`,
 * a request that reached no broker, or one that was ending, is sent once more through a newly started broker.
 * `earlier`: brokers of the same project started before its boundary changed. What still runs there answers by name, and
 * nothing new starts there. One in less of a boundary than now is ended soon (`brokersBehind`); another carries on. */
export class DaemonBrokerClient {
  constructor(readonly runtimeDir: string, private readonly reacquire?: () => Promise<DaemonBrokerClient>, private earlier: DaemonBrokerClient[] = [], private readonly confined = false) {}
  private token?: string;
  /** Where the broker keeps what it writes: its runtime directory, or inside a boundary the one folder of it the
   * broker sees. */
  get stateDir(): string { return this.confined ? join(this.runtimeDir, 'state') : this.runtimeDir; }
  async request(request: DaemonRequest, signal?: AbortSignal): Promise<DaemonResponse> {
    if (this.earlier.length && request.op !== 'watch' && request.op !== 'shutdown') {
      const answered = await this.askEarlier(request, signal);
      if (answered) return answered;
    }
    return this.own(request, signal);
  }
  private async own(request: DaemonRequest, signal?: AbortSignal): Promise<DaemonResponse> {
    try { return await this.send(request, signal); } catch (error) {
      if (!this.reacquire || !(brokerGone(error) || this.confined && brokerReset(error))) throw error;
      const next = await this.reacquire();
      if (brokerReset(error)) {
        // Sent again only when it can't happen twice. The broker records a start before it starts anything.
        if (request.op === 'send' || request.op === 'restart' || request.op === 'start' && !request.spec.persist) throw error;
        if (request.op === 'start' && await next.send({ op: 'describe', name: request.spec.name }, signal).then(described => described.op === 'describe' && described.daemon.owner === request.owner, () => false)) throw error;
      }
      return next.send(request, signal);
    }
  }
  /** What a process kept from before answers; null when the request is this broker's. A restart moves the process here. */
  private async askEarlier(request: Exclude<DaemonRequest, { op: 'watch' | 'shutdown' }>, signal?: AbortSignal): Promise<DaemonResponse | null> {
    const kept = [];
    for (const broker of [...this.earlier]) {
      const listed = await broker.send({ op: 'list' }, signal).catch(() => null);
      const live = listed?.op === 'list' ? listed.daemons.filter(daemon => !FINISHED.includes(daemon.state)) : [];
      // Its answer above may be outdated already, so the broker itself decides whether it can end.
      if (!live.length && await broker.send({ op: 'shutdown', idle: true }).then(() => true, (error: unknown) => !(error instanceof SupervisorRequestError && error.code === 'IN_USE'))) {
        this.earlier = this.earlier.filter(other => other !== broker);
        continue;
      }
      kept.push({ broker, live });
    }
    if (request.op === 'list') {
      const own = await this.own(request, signal);
      return own.op === 'list' ? { op: 'list', daemons: [...own.daemons, ...kept.flatMap(({ live }) => live)] } : own;
    }
    const name = request.op === 'start' ? request.spec.name : request.name;
    const holder = kept.find(({ live }) => live.some(daemon => daemon.name === name))?.broker;
    if (!holder) return null;
    if (request.op !== 'restart') return holder.send(request, signal);
    const described = await holder.send({ op: 'describe', name }, signal);
    if (described.op !== 'describe') throw new Error('Supervisor returned an invalid describe response');
    if (request.env === undefined && described.spec.envNames.length) throw new SupervisorRequestError('ENVIRONMENT_UNAVAILABLE', `Process ${name} started before this workspace's sandbox changed, so it can't be restarted with the environment it had; stop it and start it again`);
    await holder.send({ op: 'stop', name, timeoutMs: request.timeoutMs }, signal);
    const { envNames: _names, ...spec } = described.spec;
    const started = await this.own({ op: 'start', owner: described.daemon.owner, spec: { ...spec, env: request.env ?? {} } }, signal);
    if (started.op !== 'start') throw new Error('Supervisor returned an invalid start response');
    return { op: 'restart', daemon: started.daemon };
  }
  private async send(request: DaemonRequest, signal?: AbortSignal): Promise<DaemonResponse> {
    const result = Promise.withResolvers<DaemonResponse>();
    if (signal?.aborted) { result.reject(signal.reason); return result.promise; }
    const socket = createConnection(join(this.runtimeDir, 'broker.sock'));
    const parts: string[] = [];
    const abort = () => socket.destroy(new Error('Supervisor request aborted', { cause: signal?.reason }));
    signal?.addEventListener('abort', abort, { once: true });
    socket.setEncoding('utf8');
    // Read once connected: a broker has its secret before it listens. One of an earlier release has none and asks for none.
    socket.on('connect', async () => {
      this.token ??= await readFile(join(this.runtimeDir, BROKER_TOKEN), 'utf8').catch(() => undefined);
      if (!socket.destroyed) socket.write(JSON.stringify({ ...request, token: this.token }) + '\n');
    });
    // Bun names a folder that isn't there yet `EINVAL` where the path is too long for a socket's address.
    socket.on('error', error => result.reject('code' in error && error.code === 'EINVAL' && !existsSync(this.runtimeDir) ? Object.assign(new Error(`No supervisor runs in ${this.runtimeDir}`, { cause: error }), { code: 'ENOENT' }) : error));
    socket.on('close', () => { signal?.removeEventListener('abort', abort); result.reject(Object.assign(new Error('Supervisor connection closed before a response'), { code: 'ECONNRESET' })); });
    socket.on('data', (data: string) => {
      const newline = data.indexOf('\n');
      parts.push(newline === -1 ? data : data.slice(0, newline));
      if (newline === -1) return;
      try {
        const reply = BrokerReplySchema.parse(JSON.parse(parts.join('')));
        if (reply.ok) result.resolve(reply.value); else result.reject(new SupervisorRequestError(reply.code, reply.error));
      } catch (error) { result.reject(error); }
      socket.destroy();
    });
    return result.promise;
  }
}
const clients = new Map<string, Promise<DaemonBrokerClient>>();

/** The broker of the workspace whose checkout `projectDirectory` is, inside the workspace's boundary where this machine
 * applies one (`commandSandbox`). Whatever it starts is inside too, so a caller has nothing to add; a folder that is no
 * workspace's checkout is refused there. */
export async function daemonClientForProject(projectDirectory: string): Promise<DaemonBrokerClient> {
  const project = resolve(projectDirectory);
  const boundary = await commandSandbox()?.confine(project, []) ?? null;
  return acquire(project, boundary?.digest ?? null, false);
}

/** The broker of GitSpace's own work in `directory`, outside any boundary: only for programs GitSpace wrote or chose
 * whose arguments and files no workspace supplies. Never for a workspace's command. */
export function gitSpaceClientFor(directory: string): Promise<DaemonBrokerClient> {
  return acquire(resolve(directory), null, true);
}

/** Named for the project, and for the boundary where there is one: a changed boundary gets another broker. */
function runtimeDirectory(project: string, boundary: string | null, own: boolean): string {
  if (!own && boundary === null) return getDaemonRuntimeDir(project);
  return join(supervisorHome(), createHash('sha256').update(`${project}\0${own ? 'gitspace' : boundary}`).digest('hex').slice(0, 24));
}

/** The project's brokers in other directories that still answer. */
async function earlierBrokers(project: string, current: string): Promise<DaemonBrokerClient[]> {
  const found: DaemonBrokerClient[] = [];
  for (const name of await readdir(supervisorHome()).catch(() => [])) {
    const directory = join(supervisorHome(), name);
    if (directory === current) continue;
    const record = await readBrokerRecord(directory);
    if (record?.project !== project || record.gitspace) continue;
    const client = new DaemonBrokerClient(directory, undefined, [], record.boundary !== undefined);
    if (await client.request({ op: 'list' }).then(() => true, () => false)) found.push(client);
  }
  return found;
}

function acquire(project: string, boundary: string | null, own: boolean): Promise<DaemonBrokerClient> {
  const runtimeDir = runtimeDirectory(project, boundary, own);
  const existing = clients.get(runtimeDir);
  if (existing) return existing;
  const connecting: Promise<DaemonBrokerClient> = (async () => {
    const client = new DaemonBrokerClient(runtimeDir, () => {
      // This broker is gone: drop it from the cache so the next acquisition starts one.
      if (clients.get(runtimeDir) === connecting) clients.delete(runtimeDir);
      return own ? gitSpaceClientFor(project) : daemonClientForProject(project);
    }, own ? [] : await earlierBrokers(project, runtimeDir), boundary !== null);
    const probe = new DaemonBrokerClient(runtimeDir);
    try { await probe.request({ op: 'list' }); return client; } catch (error) {
      if (!brokerGone(error) && !brokerReset(error)) throw error;
    }
    let broker: { child: ChildProcess; refusal: () => Promise<string> } | undefined;
    let spawnError: Error | undefined;
    const deadline = Date.now() + SHUTDOWN_DEADLINE_MS + 10_000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      const code = broker?.child.exitCode;
      if (boundary !== null && broker && code !== null && code !== undefined && code !== LOCKED && code !== 0) throw new CommandSandboxRefusal(await broker.refusal());
      // A broker still shutting down keeps its lock, so one started meanwhile exits at once; another is started once it
      // has, until the old broker is gone.
      if (!broker || code !== null) {
        broker = boundary === null ? startUnconfined(project, runtimeDir, own) : await startConfined(project, runtimeDir, boundary);
        broker.child.unref();
        broker.child.once('error', error => { spawnError = error; });
      }
      try { await probe.request({ op: 'list' }); return client; } catch (error) {
        if (!brokerGone(error) && !brokerReset(error)) throw error;
      }
      await Bun.sleep(boundary === null ? 100 : 20);
    }
    throw new Error('GitSpace supervisor failed to become reachable');
  })();
  clients.set(runtimeDir, connecting);
  void connecting.catch(() => { if (clients.get(runtimeDir) === connecting) clients.delete(runtimeDir); });
  return connecting;
}

/** Starts one of this package's own processes, from the release that runs or from source. */
export const workerArguments = (worker: string): string[] => [process.execPath, process.env.GITSPACE_SUPERVISOR_WORKER_ENTRY ?? fileURLToPath(new URL('./entry.ts', import.meta.url)), worker];

function startUnconfined(project: string, runtimeDir: string, own: boolean) {
  const [program = process.execPath, ...args] = workerArguments(DAEMON_BROKER_WORKER_ARG);
  const child = spawn(program, args, { detached: true, stdio: 'ignore', env: { ...process.env, GITSPACE_SUPERVISOR_PROJECT: project, GITSPACE_SUPERVISOR_DIRECTORY: runtimeDir, GITSPACE_SUPERVISOR_OWN: own ? '1' : '0' } });
  return { child, refusal: async () => '' };
}

/** Starts the project's broker inside its boundary. Its runtime directory stays outside, with its record, its lock and
 * the socket callers connect to; only `state` in it is the broker's. Its environment is the workspace's, never the
 * machine's: what it starts can inherit it. */
async function startConfined(project: string, runtimeDir: string, boundary: string) {
  const sandbox = commandSandbox();
  if (!sandbox) throw new Error('The command sandbox was removed while a broker started');
  const state = join(runtimeDir, 'state');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const socket = join(runtimeDir, 'broker.sock');
  const linux = process.platform === 'linux';
  // On macOS the broker makes the socket itself, in a place where it may make nothing else.
  if (!linux) await rm(socket, { force: true });
  const command = await sandbox.confine(project, workerArguments(DAEMON_BROKER_WORKER_ARG), {
    extra: [{ kind: 'write', path: state }], listen: socket, ...linux ? { lock: join(runtimeDir, 'broker.held') } : {},
  });
  const [program, ...args] = command?.argv ?? [];
  if (program === undefined) throw new Error('The command sandbox was turned off while a broker started');
  const kept = ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TZ'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]);
  const env = {
    ...Object.fromEntries(kept), ...await sandbox.environment(project),
    GITSPACE_SUPERVISOR_PROJECT: project, GITSPACE_SUPERVISOR_STATE: state, GITSPACE_SUPERVISOR_SOCKET: linux ? 'descriptor' : socket, GITSPACE_SUPERVISOR_TOKEN: await brokerToken(runtimeDir),
  };
  const log = join(runtimeDir, 'start.log');
  const output = await open(log, 'w', 0o600);
  try {
    const child = spawn(program, args, { cwd: state, detached: true, stdio: ['ignore', 'ignore', output.fd], env });
    const launcher = child.pid === undefined ? null : await processIdentity(child.pid);
    // One that lost the lock to another leaves the other's record.
    if (child.exitCode === null) await writeFile(join(runtimeDir, BROKER_RECORD), JSON.stringify({ project, boundary, strength: sandbox.strength ?? undefined, launcher } satisfies BrokerRecord), { mode: 0o600 });
    return { child, refusal: async () => (await readFile(log, 'utf8')).trim() || 'GitSpace could not apply this workspace’s sandbox, so the command did not run.' };
  } finally { await output.close(); }
}

/** Disconnect callers only: process lifetime is not coupled to agent/client lifetime. */
export async function closeDaemonClients(): Promise<void> { clients.clear(); }

/** Whether a broker of the workspace whose checkout is `projectDirectory` still answers, one of an earlier machine
 * process included. */
export async function hasLiveBroker(projectDirectory: string): Promise<boolean> { return (await earlierBrokers(resolve(projectDirectory), '')).length > 0; }

/** Ends every broker of the workspace whose checkout is `projectDirectory`, with everything it started: the checkout is
 * about to be removed. */
export async function stopProjectBrokers(projectDirectory: string): Promise<void> {
  const project = resolve(projectDirectory);
  for (const name of await readdir(supervisorHome()).catch(() => [])) {
    const directory = join(supervisorHome(), name);
    const record = await readBrokerRecord(directory);
    if (record?.project !== project || record.gitspace) continue;
    clients.delete(directory);
    await new DaemonBrokerClient(directory).request({ op: 'shutdown' }).catch(() => null);
    if (!record.launcher) continue;
    // The launcher ends what the broker left running before it ends itself.
    for (let wait = 0; wait < 100 && await sameProcess(record.launcher); wait++) await Bun.sleep(50);
    await signalIdentity(record.launcher, 'SIGKILL');
  }
}
