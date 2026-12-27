// Docker for each project on this machine: a container engine of its own, in walls of its own (`supervisor/native/engine.c`),
// whose socket only that project's workspaces see. Containers, images, volumes and what a container may open are the
// project's. The walls don't rest on what an engine is asked, so nothing here reads its requests.
//
// Under `engines/<project>`, which no workspace and no engine writes but for `storage`: `socket/docker.sock`, where
// workspaces ask; `control.sock`, where this file does; `engine.json`, `daemon.json` and `policy`, what the engine
// starts with; `storage`, everything Docker keeps. A small process of the launcher listens there and starts the engine
// with the first request; it ends the engine 15 minutes after the last one, unless a container runs. It outlives this
// process, as process brokers do.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { ContainersReport } from '@gitspace/protocol/deployment';
import { BoundaryStrengthSchema, CommandSandbox, ContainedFiles, measureCommandSandbox, type BoundaryStrength, type SandboxWorkspace } from '@gitspace/supervisor';
import { containersReportFile } from './command-sandbox.js';
import { containerSystem, installContainerPrograms, installedContainerPrograms, removeOldContainerPrograms, type ContainerPrograms, type ContainerSystem, type ExtraIds, type InstalledContainerPrograms } from './container-programs.js';

/** What of the system an engine and its helpers read. Of `/etc` no more than programs need: a container may open all of
 * it. */
const SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/etc/ssl', '/etc/ca-certificates', '/etc/alternatives', '/etc/protocols', '/etc/services', '/etc/ld.so.cache', '/etc/nsswitch.conf', '/etc/localtime'];
const IDLE_SECONDS = 15 * 60;
/** How long after a failed download of a new version it is tried again. */
const RETRY_MS = 30 * 60_000;

/** How long commands that lost the engine are told that it was started again. */
const RENEWED_MS = 5 * 60_000;

/** `strength`: the rules it was started by; absent from a release that kept none. */
const EngineSchema = z.object({ projectId: z.string().min(1), digest: z.string(), programs: z.string(), strength: BoundaryStrengthSchema.optional() });
type Engine = z.infer<typeof EngineSchema>;
interface Ready { readonly programs: ContainerPrograms; readonly users: ExtraIds; readonly groups: ExtraIds }

/** What an engine answers is a project's to choose. */
const NameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/u);
const LabelsSchema = z.record(z.string(), z.string()).nullable().optional();
const ContainerListSchema = z.array(z.object({ Id: NameSchema, Labels: LabelsSchema })).max(10_000);
const VolumeListSchema = z.object({ Volumes: z.array(z.object({ Name: NameSchema })).max(10_000).nullable() });
const NetworkListSchema = z.array(z.object({ Id: NameSchema })).max(10_000);
const COMPOSE_FOLDER = 'com.docker.compose.project.working_dir', COMPOSE_PROJECT = 'com.docker.compose.project';

export interface ContainerEnginesOptions {
  readonly environmentRoot: string;
  readonly sandbox: () => CommandSandbox | null;
  /** Every checkout this machine keeps, closed ones included, and whether it is in use; null before that is known. */
  readonly checkouts: () => readonly { readonly projectId: string; readonly rootPath: string; readonly open: boolean }[] | null;
  /** For tests: programs and ids found another way, and how long an unused engine runs. */
  readonly programs?: () => Promise<InstalledContainerPrograms | null>;
  readonly system?: () => Promise<ContainerSystem>;
  readonly idleSeconds?: number;
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export class ContainerEngines {
  private ready: Ready | null = null;
  private installing: Promise<void> | null = null;
  private failedAt = 0;
  /** The report as this process last looked. */
  private seen: string | null = null;
  /** What is done for one project, one after another. */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** The folders each project's engine was last told of, and which folder stood there. */
  private readonly told = new Map<string, Map<string, string>>();
  /** When each project's engine was last ended for older rules. */
  private readonly renewed = new Map<string, number>();

  constructor(private readonly options: ContainerEnginesOptions) {}

  private folder(projectId: string): string { return join(this.options.environmentRoot, 'engines', createHash('sha256').update(projectId).digest('hex').slice(0, 12)); }

  /** Whether projects here get an engine: `setup` where an administrator can make it so, null where the computer or its
   * sandbox can't. */
  get report(): ContainersReport | null {
    const sandbox = this.options.sandbox();
    if (process.platform !== 'linux' || process.getuid?.() === 0 || !sandbox?.applies) return null;
    if (sandbox.level !== 'full') return sandbox.options.measured.restricted ? 'setup' : null;
    return this.ready ? 'ready' : 'setup';
  }

  /** What a workspace of the project gets: where its engine listens and Docker's own commands, or `setup`. */
  of(projectId: string): SandboxWorkspace['containers'] {
    const report = this.report;
    if (report !== 'ready' || !this.ready) return report === null ? undefined : 'setup';
    const { client, plugins } = this.ready.programs;
    return { socket: join(this.folder(projectId), 'socket'), client, plugins, renewed: Date.now() - (this.renewed.get(projectId) ?? 0) < RENEWED_MS };
  }

  /** Looks what the computer has now, and gets this build's versions of Docker's programs where only an earlier build's
   * are. Returns whether the report changed since this process last looked. */
  async look(): Promise<boolean> {
    const { environmentRoot } = this.options;
    const [installed, { users, groups, packages }] = await Promise.all([(this.options.programs ?? (() => installedContainerPrograms(environmentRoot)))(), (this.options.system ?? containerSystem)()]);
    this.ready = installed && users && groups && packages.length === 0 ? { programs: installed.programs, users, groups } : null;
    if (installed?.older && !this.installing && Date.now() - this.failedAt >= RETRY_MS) {
      this.installing = installContainerPrograms(environmentRoot).then(() => undefined, (error: unknown) => {
        this.failedAt = Date.now();
        console.error('[gitspace-containers]', `Docker’s programs of this release were not installed: ${message(error)}`);
      }).finally(() => { this.installing = null; });
    }
    // The host's relay connection tells the account too, from there. `gitspace machine allow-docker` writes it as well,
    // so it can hold news before this process has seen it.
    const file = containersReportFile(environmentRoot), now = this.report ?? '';
    const written = await readFile(file, 'utf8').catch(() => ''), before = this.seen ?? written;
    this.seen = now;
    if (written !== now) {
      await mkdir(environmentRoot, { recursive: true, mode: 0o700 });
      await replace(file, now);
    }
    return before !== now;
  }

  private turn<Result>(projectId: string, work: () => Promise<Result>): Promise<Result> {
    const result = (this.turns.get(projectId) ?? Promise.resolve()).then(work);
    const settled = result.catch(() => undefined);
    this.turns.set(projectId, settled);
    void settled.then(() => { if (this.turns.get(projectId) === settled) this.turns.delete(projectId); });
    return result;
  }

  /** Has the project's engine ready to start with the checkouts open now, and tells one that runs of them. A command
   * never waits for the engine itself nor fails for its sake. */
  async open(projectId: string): Promise<void> {
    if (this.report !== 'ready') return;
    await this.start(projectId).catch((error: unknown) => console.error('[gitspace-containers]', projectId, message(error)));
  }
  /** The same, and says why it couldn't. */
  start(projectId: string): Promise<void> { return this.turn(projectId, () => this.prepare(projectId)); }

  private async prepare(projectId: string): Promise<void> {
    const ready = this.ready, sandbox = this.options.sandbox();
    if (!ready || !sandbox) return;
    const folder = this.folder(projectId);
    const launcher = await sandbox.launcherPath();
    const storage = join(folder, 'storage'), data = join(storage, 'docker'), temporary = join(storage, 'tmp'), daemon = join(folder, 'daemon.json');
    const settings = JSON.stringify({
      'data-root': data, 'exec-root': '/run/docker', pidfile: '/run/docker.pid', hosts: ['fd://'], 'log-level': 'warn',
      'log-driver': 'json-file', 'log-opts': { 'max-size': '10m', 'max-file': '3' },
      builder: { gc: { enabled: true, defaultMaxUsedSpace: '10GB' } },
    });
    const base = [
      'namespaces\t1', 'landlock\t0', 'sockets\t0', `users\t${ready.users.start} ${ready.users.count}`, `groups\t${ready.groups.start} ${ready.groups.count}`,
      `idle\t${this.options.idleSeconds ?? IDLE_SECONDS}`, `temp\t${temporary}`,
      ...SYSTEM.map(path => `read?\t${path}`), `read\t${ready.programs.engine}`, `read\t${launcher}`, `read\t${daemon}`, `write\t${storage}`,
    ];
    const strength = sandbox.strength ?? undefined;
    const engine: Engine = { projectId, digest: createHash('sha256').update(JSON.stringify([settings, base, strength])).digest('hex'), programs: ready.programs.root, strength };
    const roots = await this.standing(projectId);
    let state = await ask(folder, 'status');
    // One that runs keeps what it started with, and with it its containers, until it has nothing to do.
    if (state === 'waiting' && (await readEngine(folder))?.digest !== engine.digest) { await ask(folder, 'stop'); state = null; }
    if (state !== null) {
      const told = this.told.get(projectId) ?? new Map<string, string>();
      // One that runs keeps a checkout closed meanwhile until it ends; the next starts without it.
      for (const root of told.keys()) if (!roots.has(root) && await ask(folder, `remove\t${root}`) !== null) told.delete(root);
      for (const [root, identity] of roots) {
        if (told.get(root) === identity) continue;
        const answer = await ask(folder, `add\t${root}`);
        if (answer !== 'ok') throw new Error(`the project’s container engine can’t open ${root}: ${answer ?? 'no answer'}`);
        told.set(root, identity);
      }
      this.told.set(projectId, told);
      return;
    }
    for (const path of [folder, join(folder, 'socket'), storage]) await mkdir(path, { recursive: true, mode: 0o700 });
    // Containers can write there: what one put in the way of these two goes, and no link is followed.
    const kept = new ContainedFiles(storage);
    for (const name of ['docker', 'tmp']) {
      if (await kept.lstat(name).then(entry => !entry.isDirectory(), () => false)) await kept.remove(name);
      await kept.makeFolder(name);
    }
    await kept.chmod('tmp', 0o1777);
    const policy = join(folder, 'policy');
    await replace(daemon, settings);
    await replace(policy, [...base, ...[...roots.keys()].map(root => `write?\t${root}`)].map(line => `${line}\n`).join(''));
    await replace(join(folder, 'engine.json'), JSON.stringify(engine));
    const child = Bun.spawn([launcher, '--engine', folder, policy, 'dockerd', '--rootless', '--config-file', daemon], {
      cwd: '/', stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      // All a container can read of it.
      env: { PATH: `${ready.programs.engine}:/usr/sbin:/usr/bin:/sbin:/bin`, HOME: '/root', XDG_RUNTIME_DIR: '/run', LANG: 'C.UTF-8' },
    });
    child.unref();
    const errors = new Response(child.stderr).text(), reader = child.stdout.getReader();
    const { value } = await reader.read();
    void reader.cancel();
    if (value === undefined) throw new Error((await errors).trim() || `the project’s container engine did not start (exit code ${await child.exited})`);
    this.told.set(projectId, roots);
  }

  /** The project's checkouts on the disk, and which folder each is. */
  private async standing(projectId: string): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const { rootPath, projectId: owner, open } of this.options.checkouts() ?? []) {
      const entry = owner === projectId && open && !/[\n\t]/u.test(rootPath) ? await lstat(rootPath).catch(() => null) : null;
      if (entry?.isDirectory()) found.set(rootPath, `${entry.dev}:${entry.ino}`);
    }
    return found;
  }

  /** The engines here started by rules `which` picks (null: those of a release that kept none), and whether each runs or
   * only waits for a request. */
  async startedWith(which: (held: BoundaryStrength | null) => boolean): Promise<{ projectId: string; running: boolean }[]> {
    const root = join(this.options.environmentRoot, 'engines'), found: { projectId: string; running: boolean }[] = [];
    for (const name of await readdir(root).catch(() => [])) {
      const engine = await readEngine(join(root, name));
      if (!engine || engine.projectId === TRIED || !which(engine.strength ?? null)) continue;
      // One that doesn't answer in time is there.
      const state = await ask(join(root, name), 'status').catch(() => 'running');
      if (state !== null) found.push({ projectId: engine.projectId, running: state === 'running' });
    }
    return found;
  }

  /** Ends the project's engine and has one ready that runs by the rules of now. Images, volumes and containers stay, and
   * the containers that ran start again. */
  renew(projectId: string): Promise<void> {
    return this.turn(projectId, async () => {
      const folder = this.folder(projectId), socket = join(folder, 'socket/docker.sock');
      const failed = (error: unknown) => { console.error('[gitspace-containers]', projectId, message(error)); };
      const ran = await ask(folder, 'status') === 'running'
        ? await askDocker(socket, 'GET', '/containers/json', AbortSignal.timeout(20_000)).then(listed => ContainerListSchema.parse(listed)).catch((error: unknown) => { failed(error); return []; }) : [];
      await ask(folder, 'stop');
      this.told.delete(projectId);
      if (!this.options.checkouts()?.some(checkout => checkout.open && checkout.projectId === projectId)) return;
      this.renewed.set(projectId, Date.now());
      await this.prepare(projectId);
      // Listed newest first; one may need another that is older.
      for (const { Id } of ran.toReversed()) await askDocker(socket, 'POST', `/containers/${Id}/start`, AbortSignal.timeout(120_000)).catch(failed);
    });
  }

  /** Ends the engines of projects with no workspace open here, containers included. Their images and volumes stay. */
  async settle(): Promise<void> {
    const root = join(this.options.environmentRoot, 'engines'), checkouts = this.options.checkouts();
    if (checkouts === null) return;
    const used = new Set<string>();
    for (const name of await readdir(root).catch(() => [])) {
      const folder = join(root, name), engine = await readEngine(folder);
      if (!engine || engine.projectId === TRIED) continue;
      await this.turn(engine.projectId, async () => {
        if (this.report === null || !checkouts.some(({ projectId, open }) => open && projectId === engine.projectId)) { await ask(folder, 'stop'); this.told.delete(engine.projectId); }
        else if (await ask(folder, 'status') !== null) used.add(engine.programs);
      }).catch((error: unknown) => console.error('[gitspace-containers]', engine.projectId, message(error)));
    }
    await removeOldContainerPrograms(this.options.environmentRoot, used);
  }

  /** Before a checkout is deleted: ends the containers Compose made for it, with their volumes, and makes files that
   * belong to a container's users this machine's user's, who could not delete them. */
  async leave(projectId: string, rootPath: string): Promise<void> {
    const folder = this.folder(projectId);
    if (!await readEngine(folder)) return;
    await this.turn(projectId, async () => {
      if (await ask(folder, 'status') !== null) {
        await removeComposed(join(folder, 'socket/docker.sock'), rootPath).catch((error: unknown) => console.error('[gitspace-containers]', projectId, message(error)));
        await ask(folder, `remove\t${rootPath}`);
      }
      this.told.get(projectId)?.delete(rootPath);
      await this.claim(rootPath);
    }).catch((error: unknown) => console.error('[gitspace-containers]', projectId, message(error)));
  }

  /** Deletes all the project's engine kept, its volumes included: its last checkout here is gone. `trash`: moves a
   * folder where it is deleted. */
  async remove(projectId: string, trash: (folder: string) => Promise<unknown>): Promise<void> {
    const folder = this.folder(projectId);
    if (!await readEngine(folder)) return;
    await this.turn(projectId, async () => {
      await ask(folder, 'stop');
      this.told.delete(projectId);
      await this.claim(join(folder, 'storage'));
      await trash(folder);
    }).catch((error: unknown) => console.error('[gitspace-containers]', projectId, message(error)));
  }

  /** Makes every file under `path` this machine's user's. */
  private async claim(path: string): Promise<void> {
    const ready = this.ready, launcher = await this.options.sandbox()?.launcherPath();
    if (!ready || launcher === undefined || !await lstat(path).then(entry => entry.isDirectory(), () => false)) return;
    const policy = join(this.options.environmentRoot, 'engines', `claim-${randomUUID()}`);
    await writeFile(policy, [
      'namespaces\t1', 'landlock\t0', 'sockets\t0', `users\t${ready.users.start} ${ready.users.count}`, `groups\t${ready.groups.start} ${ready.groups.count}`,
      ...SYSTEM.map(each => `read?\t${each}`), `write\t${path}`,
    ].map(line => `${line}\n`).join(''), { mode: 0o600 });
    try {
      const child = Bun.spawn([launcher, '--as-everyone', policy, '/usr/bin/find', path, '-xdev', '!', '-uid', '0', '-exec', '/usr/bin/chown', '-h', '0:0', '{}', '+'], { cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
      const errors = new Response(child.stderr).text();
      if (await child.exited !== 0) throw new Error(`files containers left in ${path} stay: ${(await errors).trim().slice(0, 500)}`);
    } finally { await rm(policy, { force: true }); }
  }
}

/** Asks the process that keeps the engine in `folder`; null when there is none. It ends an engine for `stop`, which
 * gives containers time to end. One that is there and doesn't answer in time is an error. */
function ask(folder: string, request: string): Promise<string | null> {
  const { promise, resolve, reject } = Promise.withResolvers<string | null>();
  const socket = connect(join(folder, 'control.sock'));
  let answer = '';
  socket.setTimeout(90_000, () => { reject(new Error('the project’s container engine did not answer')); socket.destroy(); });
  socket.on('connect', () => socket.write(`${request}\n`));
  socket.on('data', part => { answer += part.toString(); });
  socket.on('error', () => undefined);
  socket.on('close', () => resolve(answer.trim() || null));
  return promise;
}

/** What the engine in `folder` last started with; null where none was. */
function readEngine(folder: string): Promise<Engine | null> {
  return readFile(join(folder, 'engine.json'), 'utf8').then(text => EngineSchema.parse(JSON.parse(text)), () => null);
}

async function replace(path: string, text: string): Promise<void> {
  await writeFile(`${path}.next`, text, { mode: 0o600 });
  await rename(`${path}.next`, path);
}

/** Asks the engine itself. What is gone already, or done already, is no error. */
async function askDocker(socket: string, method: 'GET' | 'POST' | 'DELETE', path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`http://docker${path}`, { method, unix: socket, signal });
  const text = await response.text();
  if (!response.ok && ![304, 404, 409].includes(response.status)) throw new Error(`Docker answered HTTP ${response.status}: ${text.slice(0, 200)}`);
  return method === 'GET' ? JSON.parse(text) : null;
}

/** Deletes the containers Compose made from a file in `rootPath`, and the volumes and networks of their Compose projects
 * that no other checkout's containers use. */
async function removeComposed(socket: string, rootPath: string): Promise<void> {
  const signal = AbortSignal.timeout(120_000);
  const containers = ContainerListSchema.parse(await askDocker(socket, 'GET', '/containers/json?all=1', signal));
  const own = containers.filter(({ Labels }) => { const folder = Labels?.[COMPOSE_FOLDER]; return folder === rootPath || folder?.startsWith(`${rootPath}/`); });
  const names = new Set(own.flatMap(({ Labels }) => Labels?.[COMPOSE_PROJECT] ?? []));
  for (const { Id } of own) await askDocker(socket, 'DELETE', `/containers/${Id}?force=1&v=1`, signal);
  for (const name of names) {
    if (containers.some(container => !own.includes(container) && container.Labels?.[COMPOSE_PROJECT] === name)) continue;
    const filters = `filters=${encodeURIComponent(JSON.stringify({ label: [`${COMPOSE_PROJECT}=${name}`] }))}`;
    for (const { Name } of VolumeListSchema.parse(await askDocker(socket, 'GET', `/volumes?${filters}`, signal)).Volumes ?? []) await askDocker(socket, 'DELETE', `/volumes/${Name}`, signal);
    for (const { Id } of NetworkListSchema.parse(await askDocker(socket, 'GET', `/networks?${filters}`, signal))) await askDocker(socket, 'DELETE', `/networks/${Id}`, signal);
  }
}

/** The project name an engine is tried under, which no project has. */
const TRIED = 'gitspace machine allow-docker';
/** Starts an engine as a project gets it, asks it for its version and removes it. What went wrong, or null.
 * `launchers`: the folder the machine keeps its launcher in. */
export async function tryContainerEngine(environmentRoot: string, launchers: string): Promise<string | null> {
  const sandbox = new CommandSandbox({ environmentRoot, launchers, workspaceOf: () => null, checkoutRoots: () => [], temporaryFolder: async () => environmentRoot, shared: [], measured: await measureCommandSandbox(launchers), setting: 'on' });
  const engines = new ContainerEngines({ environmentRoot, sandbox: () => sandbox, checkouts: () => [] });
  await engines.look();
  const given = engines.of(TRIED);
  if (typeof given !== 'object') return 'something it needs is still missing';
  try {
    await engines.start(TRIED);
    const response = await fetch('http://docker/version', { unix: join(given.socket, 'docker.sock'), signal: AbortSignal.timeout(120_000) });
    return response.ok ? null : z.object({ message: z.string() }).catch({ message: `it answered HTTP ${response.status}` }).parse(await response.json()).message;
  } catch (error) { return message(error); }
  // Docker makes folders nobody may enter, which are opened to be emptied.
  finally { await engines.remove(TRIED, folder => new ContainedFiles(dirname(folder)).remove(folder)); }
}
