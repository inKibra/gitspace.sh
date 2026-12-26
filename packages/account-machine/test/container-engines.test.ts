// Docker for each project, with real engines and containers: what a container with every right reaches, what the
// project's workspaces share, and when an engine ends. Needs a computer set up by `gitspace machine allow-docker` and
// the network; elsewhere it is skipped, and with GITSPACE_REQUIRE_CONTAINERS=1 it fails instead.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ContainedFiles, sandboxLevel } from '@gitspace/supervisor';
import { ContainerEngines } from '../src/container-engines.js';
import { containerSystem, installContainerPrograms, type ContainerPrograms } from '../src/container-programs.js';
import { applicable, attachment, boundaryFixture, measured, removeBoundaryFixtures } from './boundary-fixture.js';

const required = process.env.GITSPACE_REQUIRE_CONTAINERS === '1';
const system = await containerSystem();
const possible = process.platform === 'linux' && process.getuid?.() !== 0 && sandboxLevel(measured) === 'full' && system.packages.length === 0 && system.users !== null && system.groups !== null;
test.skipIf(!required)('this computer can give projects a Docker of their own', () => { expect({ possible, system }).toMatchObject({ possible: true }); });

const ALPINE = 'alpine:3.22', REDIS = 'redis:7-alpine';
const MINUTES = 60_000;

afterAll(removeBoundaryFixtures);

describe.skipIf(!applicable)('what a workspace’s commands get of Docker', () => {
  const { root, ledger, bash, open, close } = boundaryFixture('docker', measured, { of: projectId => projectId === 'riverbend-bakery' ? { socket, client, plugins } : 'setup', open: async () => undefined });
  const socket = join(root, 'given/socket'), client = join(root, 'given/client'), plugins = join(root, 'given/plugins');
  let server: Bun.Server<undefined>;
  beforeAll(async () => {
    for (const path of [socket, client, plugins]) await mkdir(path, { recursive: true });
    await writeFile(join(client, 'docker'), '#!/bin/sh\nexec curl -s --unix-socket "${DOCKER_HOST#unix://}" http://docker/\n', { mode: 0o755 });
    await writeFile(join(plugins, 'docker-compose'), 'its plugins');
    server = Bun.serve({ unix: join(socket, 'docker.sock'), fetch: () => new Response('its engine, ') });
    await open();
  }, 30_000);
  afterAll(async () => { await server.stop(true); await close(); });

  test('`docker` finds the project’s engine and its plugins', async () => {
    expect(await bash('docker; cat ~/.docker/cli-plugins/docker-compose')).toBe('Exit code: 0\nits engine, its plugins');
  });

  test('another project’s commands don’t reach that engine', async () => {
    const reached = await bash(`curl -s --unix-socket ${join(socket, 'docker.sock')} http://docker/; ls ${socket}`, ledger);
    expect(reached).not.toContain('its engine');
    expect(reached).toContain('is outside this workspace');
  });

  test('where an administrator can set it up, `docker` says how', async () => {
    expect(await bash('docker compose up', ledger)).toContain('gitspace machine allow-docker');
  });
});

describe.skipIf(!possible || !required)('a project’s container engine', () => {
  // A running engine is given the time a slow computer takes; the idle one is another project's, below.
  const idle = { seconds: 900 };
  let programs: Promise<ContainerPrograms>;
  let engines: ContainerEngines;
  const fixture = boundaryFixture('containers', measured, { of: projectId => engines.of(projectId), open: projectId => engines.open(projectId) });
  const { storefront, ledger, state, sandbox, secret, checkouts, bash } = fixture;
  const kitchen = attachment('riverbend-bakery', 'kitchen', join(fixture.root, 'spaces/riverbend-bakery/kitchen'));
  const make = () => new ContainerEngines({
    environmentRoot: state, sandbox: () => sandbox, idleSeconds: idle.seconds, programs: async () => ({ programs: await programs, older: false }),
    checkouts: () => checkouts.map(({ attachment: { projectId, state: at }, rootPath }) => ({ projectId, rootPath, open: at !== 'detached' })),
  });

  /** Runs a program inside a workspace's sandbox, as long as it takes. */
  const run = async (argv: string[], local = storefront): Promise<{ code: number; output: string }> => {
    const command = await sandbox.confine(local.rootPath, argv);
    const child = Bun.spawn(command?.argv ?? ['/usr/bin/false'], { cwd: local.rootPath, env: { ...await sandbox.environment(local.rootPath), LANG: 'C.UTF-8' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, output: output + errors };
  };
  const docker = (...argv: string[]) => run(['docker', ...argv]);
  /** A shell in the engine itself, as a container with every right gets one: its processes, its network and a copy of its
   * view, so that the engine stays whole for the tests after. */
  const engineRoot = (script: string) => docker('run', '--rm', '--privileged', '--pid=host', '--net=host', '--ipc=host', '--cgroupns=host', '--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined', ALPINE, 'nsenter', '-t', '1', '-m', 'unshare', '-m', 'sh', '-c', script);
  const engineFolder = async (projectId: string) => {
    for (const name of await readdir(join(state, 'engines'))) {
      const path = join(state, 'engines', name);
      if ((await readFile(join(path, 'engine.json'), 'utf8').catch(() => '')).includes(`"${projectId}"`)) return path;
    }
    throw new Error(`${projectId} has no engine`);
  };
  const eventually = async (what: () => Promise<boolean>) => { for (let tries = 0; tries < 240 && !await what(); tries++) await Bun.sleep(500); return what(); };

  beforeAll(async () => {
    programs = installContainerPrograms(join(homedir(), '.cache/gitspace/container-programs'));
    engines = make();
    await engines.look();
    await fixture.open();
    await mkdir(kitchen.rootPath, { recursive: true });
    await writeFile(join(kitchen.rootPath, 'dough.txt'), 'dough of kitchen\n');
    for (const image of [ALPINE, REDIS]) { const pulled = await docker('pull', '-q', image); if (pulled.code !== 0) throw new Error(pulled.output); }
  }, 10 * MINUTES);
  afterAll(async () => {
    for (const local of checkouts) local.attachment.state = 'detached';
    await engines.settle();
    for (const project of ['riverbend-bakery', 'crumb-co']) await engines.remove(project, folder => new ContainedFiles(dirname(folder)).remove(folder));
    await fixture.close();
  }, 5 * MINUTES);

  test('an agent’s command starts containers, which open its checkout', async () => {
    expect(await bash(`docker run --rm -v "$PWD:/app" ${ALPINE} sh -c 'cat /app/prices.txt; echo baked > /app/baked.txt'`)).toBe('Exit code: 0\nprices of storefront\n');
    expect(await readFile(join(storefront.rootPath, 'baked.txt'), 'utf8')).toBe('baked\n');
    // Refused by the engine, which can't make what it doesn't see; the agent reads why.
    const other = await bash(`docker run --rm -v ${ledger.rootPath}:/x ${ALPINE} cat /x/prices.txt`);
    expect(other).toContain('read-only file system');
    expect(other).not.toContain('prices of ledger');
  }, 3 * MINUTES);

  test('a container with every right finds no other project, login, key or program of the computer', async () => {
    const { output } = await engineRoot([
      `cat ${secret}`, `ls -a ${homedir()}`, `ls ${state} ${join(state, 'executor')}`, 'ps -eo comm', `find / -name 'control.sock' -o -name '.ssh' -o -name 'attempts.sqlite' 2>/dev/null`,
      'mount -t ext4 /dev/vda1 /mnt', 'mknod /run/disk b 253 0', 'mount -t devtmpfs none /run && ls /run/kmsg', 'echo x > /proc/sys/kernel/core_pattern', 'echo h > /proc/sysrq-trigger',
    ].join('; '));
    expect(output).not.toContain('prices of ledger');
    expect(output).not.toMatch(/control\.sock|\.ssh|attempts\.sqlite|team-ssh-key|bun test/u);
    expect(output).toMatch(/^dockerd$/mu);
    expect(output.match(/can't open|cannot access|No such file/gu)?.length).toBeGreaterThanOrEqual(2);
    expect(output).toMatch(/core_pattern: Permission denied/u);
  }, 3 * MINUTES);

  test('it can change neither GitSpace’s programs nor Docker’s, which other projects run too', async () => {
    const { engine, client } = await programs;
    const launcher = await sandbox.launcherPath(), mode = (await stat(launcher)).mode;
    const { output } = await engineRoot([
      `mount -o remount,rw,bind ${engine}`, `echo planted > ${engine}/planted`, `chmod 777 ${engine}/dockerd`, `umount ${engine}`,
      'for process in 1 2; do chmod 777 /proc/$process/exe; echo planted >> /proc/$process/exe; done',
      'mount -o remount,rw,bind /', 'mkdir /planted', `ls ${client}`,
    ].join('; '));
    expect(output.match(/Read-only file system/gu)?.length).toBeGreaterThanOrEqual(4);
    expect(existsSync(join(engine, 'planted'))).toBe(false);
    expect((await stat(join(engine, 'dockerd'))).mode & 0o777).toBe(0o755);
    expect((await stat(launcher)).mode).toBe(mode);
  }, 3 * MINUTES);

  test('it can’t end what GitSpace runs through their group of processes', async () => {
    const { output } = await engineRoot('umount -l /sys/fs/cgroup; umount -l /sys; ls /sys/fs/cgroup | wc -l; mkdir -p /run/groups; mount -t cgroup2 none /run/groups; find /run/groups -name cgroup.procs | xargs cat | sort -u | wc -l; find /run/groups -name "*.service" -o -name "*.scope" | wc -l');
    // Beneath its own /sys lies an empty one, and its groups hold no more than what `ps` shows inside.
    expect(output).toMatch(/^0\n\d+\n0\n/u);
  }, 3 * MINUTES);

  test('another project’s commands reach neither its socket nor its containers', async () => {
    const socket = join(await engineFolder('riverbend-bakery'), 'socket/docker.sock');
    const reached = await run(['docker', '-H', `unix://${socket}`, 'ps'], ledger);
    expect(reached.code).not.toBe(0);
    expect(await run(['docker', 'images', '-q'], ledger)).toEqual({ code: 0, output: '' });
    expect((await docker('images', '-q')).output).not.toBe('');
  }, 3 * MINUTES);

  test('a workspace opened later shares its images and opens its own folder', async () => {
    checkouts.push(kitchen);
    expect(await run(['docker', 'run', '--rm', '--pull=never', '-v', `${kitchen.rootPath}:/k`, ALPINE, 'cat', '/k/dough.txt'], kitchen)).toEqual({ code: 0, output: 'dough of kitchen\n' });
  }, 3 * MINUTES);

  test('Compose’s services answer on this computer, and keep their data when the engine ends', async () => {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    await writeFile(join(storefront.rootPath, 'docker-compose.yml'), `services:\n  basket:\n    image: ${REDIS}\n    ports: ["${port}:6379"]\n    volumes: ["basketdata:/data"]\nvolumes:\n  basketdata:\n`);
    const ask = async (request: string): Promise<string> => {
      const { promise, resolve } = Promise.withResolvers<string>();
      const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data: (at, data) => { resolve(data.toString()); at.end(); }, close: () => resolve(''), error: () => resolve('') } }).catch(() => null);
      if (!socket) return '';
      socket.write(`${request}\r\n`);
      return promise;
    };
    expect(await docker('compose', 'up', '-d')).toMatchObject({ code: 0 });
    expect(await eventually(async () => await ask('SET bread 7') === '+OK\r\n')).toBe(true);
    expect(await ask('SAVE')).toBe('+OK\r\n');
    // Another project can't take the port meanwhile, and is told.
    await run(['docker', 'pull', '-q', REDIS], ledger);
    expect((await run(['docker', 'run', '--rm', '-p', `${port}:6379`, REDIS, 'true'], ledger)).output).toContain(`port ${port} of this computer: address already in use`);
    // Closed here: the containers end. Open again: the volume is as it was.
    for (const local of checkouts) if (local !== ledger) local.attachment.state = 'detached';
    await engines.settle();
    expect(await ask('GET bread')).toBe('');
    for (const local of checkouts) local.attachment.state = 'ready';
    engines = make();
    await engines.look();
    expect(await docker('compose', 'up', '-d')).toMatchObject({ code: 0 });
    expect(await eventually(async () => await ask('GET bread') === '$1\r\n7\r\n')).toBe(true);
  }, 8 * MINUTES);

  test('a checkout that goes takes its Compose containers and volumes along, and files of a container’s users can be deleted', async () => {
    await docker('run', '--rm', '-v', `${storefront.rootPath}:/app`, ALPINE, 'sh', '-c', 'mkdir -m 700 /app/data; touch /app/data/rows; chown -R 999 /app/data');
    expect(await rm(join(storefront.rootPath, 'data'), { recursive: true }).then(() => 'gone', () => 'refused')).toBe('refused');
    expect((await docker('volume', 'ls', '-q')).output).toContain('basketdata');
    await engines.leave('riverbend-bakery', storefront.rootPath);
    expect((await docker('ps', '-aq')).output).toBe('');
    expect((await docker('volume', 'ls', '-q')).output).not.toContain('basketdata');
    await rm(join(storefront.rootPath, 'data'), { recursive: true });
  }, 5 * MINUTES);

  test('an engine nothing uses ends by itself, one with a container doesn’t, and a request starts it again', async () => {
    const folder = await engineFolder('crumb-co');
    for (const local of checkouts) if (local === ledger) local.attachment.state = 'detached';
    await engines.settle();
    ledger.attachment.state = 'ready';
    idle.seconds = 5;
    engines = make();
    await engines.look();
    const running = async () => await Bun.spawn(['pgrep', '-f', `^dockerd --rootless --config-file ${folder}/`], { stdout: 'ignore' }).exited === 0;
    expect(await run(['docker', 'run', '-d', '--name', 'oven', '-v', 'crumbs:/data', REDIS], ledger)).toMatchObject({ code: 0 });
    // The kernel's clock and a real process decide: more than twice as long as an unused engine gets.
    await Bun.sleep(12_000);
    expect(await running()).toBe(true);
    expect(await run(['docker', 'rm', '-f', 'oven'], ledger)).toMatchObject({ code: 0 });
    expect(await eventually(async () => !await running())).toBe(true);
    expect(await run(['docker', 'images', '-q'], ledger)).toMatchObject({ code: 0 });
    expect(await running()).toBe(true);
  }, 6 * MINUTES);

  test('a project’s last checkout takes all its engine kept along, and nothing of another’s', async () => {
    const folder = await engineFolder('crumb-co');
    // Its volumes hold files of Redis's own user.
    await engines.remove('crumb-co', path => new ContainedFiles(dirname(path)).remove(path));
    expect(existsSync(folder)).toBe(false);
    expect((await docker('images', '-q')).output).not.toBe('');
  }, 3 * MINUTES);
});
