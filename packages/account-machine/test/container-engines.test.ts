// Docker for each project, with real engines and containers: what a container with every right reaches, what the
// project's workspaces share, and when an engine ends. Needs a computer set up by `gitspace machine allow-docker` and
// the network; elsewhere it is skipped, and with GITSPACE_REQUIRE_CONTAINERS=1 it fails instead. The tests that fill the
// disk also need GITSPACE_MAY_FILL_DISK=1.
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { brokersWith, closeDaemonClients, ContainedFiles, daemonClientForProject, sandboxLevel, supervisorHome, type BoundaryStrength } from '@gitspace/supervisor';
import { reportedDocker } from '@gitspace/protocol/deployment';
import { BoundaryRenewal } from '../src/boundary-renewal.js';
import { allInside, reportedMachineFeatures } from '../src/command-sandbox.js';
import { ContainerEngines, type ContainerEnginesOptions } from '../src/container-engines.js';
import { containerSystem, installContainerPrograms, type ContainerPrograms } from '../src/container-programs.js';
import { applicable, attachment, boundaryFixture, HOLD_NAMESPACES, measured, removeBoundaryFixtures, TAKE_LEASE } from './boundary-fixture.js';

const required = process.env.GITSPACE_REQUIRE_CONTAINERS === '1';
const system = await containerSystem();
const possible = process.platform === 'linux' && process.getuid?.() !== 0 && sandboxLevel(measured) === 'full' && system.packages.length === 0 && system.users !== null && system.groups !== null;
test.skipIf(!required)('this computer can give projects a Docker of their own', () => { expect({ possible, system }).toMatchObject({ possible: true }); });

const ALPINE = 'alpine:3.22', REDIS = 'redis:7-alpine';
const MINUTES = 60_000, WEEK = 7 * 24 * 60 * MINUTES;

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
  const clock = { ahead: 0 };
  const trash = (folder: string) => new ContainedFiles(dirname(folder)).remove(folder);
  const make = (other: Partial<ContainerEnginesOptions> = {}) => new ContainerEngines({
    environmentRoot: state, sandbox: () => sandbox, idleSeconds: idle.seconds, programs: async () => ({ programs: await programs, older: false }), now: () => Date.now() + clock.ahead,
    checkouts: () => checkouts.map(({ attachment: { projectId, state: at }, rootPath }) => ({ projectId, rootPath, open: at !== 'detached' })), ...other,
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
    programs = installContainerPrograms(process.env.GITSPACE_CONTAINER_PROGRAMS ?? join(homedir(), '.cache/gitspace/container-programs'));
    engines = make();
    await engines.look();
    await fixture.open();
    await mkdir(kitchen.rootPath, { recursive: true });
    await writeFile(join(kitchen.rootPath, 'dough.txt'), 'dough of kitchen\n');
    for (const image of [ALPINE, REDIS]) { const pulled = await docker('pull', '-q', image); if (pulled.code !== 0) throw new Error(pulled.output); }
  }, 10 * MINUTES);
  afterAll(async () => {
    for (const local of checkouts) local.attachment.state = 'detached';
    await engines.settle(trash);
    for (const project of ['riverbend-bakery', 'crumb-co']) await engines.remove(project, trash);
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
    await writeFile(join(homedir(), 'mayas-login'), 'maya-login');
    const { output } = await engineRoot([
      `cat ${secret}`, `cat ${homedir()}/mayas-login`, `ls ${state} ${join(state, 'executor')}`, 'ps -eo comm', `find / -name 'control.sock' -o -name 'mayas-login' -o -name 'attempts.sqlite' 2>/dev/null`,
      'mount -t ext4 /dev/vda1 /mnt', 'mknod /run/disk b 253 0', 'mount -t devtmpfs none /run && ls /run/kmsg', 'echo x > /proc/sys/kernel/core_pattern', 'echo h > /proc/sysrq-trigger',
    ].join('; '));
    expect(output).not.toContain('prices of ledger');
    // What is in the files, and the places `find` found; `cat` names the login too, to say that it isn't there.
    expect(output).not.toMatch(/maya-login|^\/.*(?:control\.sock|mayas-login|attempts\.sqlite)|team-ssh-key|bun test/mu);
    expect(output).toMatch(/^dockerd$/mu);
    expect(output.match(/can't open|cannot access|No such file/gu)?.length).toBeGreaterThanOrEqual(2);
    expect(output).toMatch(/core_pattern: Permission denied/u);
    // A socket to a virtual machine's host (on WSL, Windows).
    expect((await engineRoot(`python3 -c 'import socket; socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)'`)).output).toContain('Address family not supported');
  }, 3 * MINUTES);

  test('what GitSpace runs for a project’s ports isn’t in its engine’s list of processes, nor is the computer’s list of disks', async () => {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    expect(await docker('run', '-d', '--name', 'counter', '-p', `${port}:80`, ALPINE, 'sleep', '3600')).toMatchObject({ code: 0 });
    const root = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').map(line => line.split(' ')).find(line => line[4] === '/')?.[2] ?? '';
    const { output } = await engineRoot(`cat /proc/[0-9]*/mountinfo | awk '$5 == "/" { print $3 }' | sort -u`);
    expect(output).toMatch(/^\d+:\d+$/mu);
    expect(output.split('\n')).not.toContain(root);
    expect(await docker('rm', '-f', 'counter')).toMatchObject({ code: 0 });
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

  test('a container started in the place of another answers at once, though it has a new hardware address', async () => {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    expect(await docker('network', 'create', 'counters')).toMatchObject({ code: 0 });
    // While another container is there, the network goes on as it was.
    expect(await docker('run', '-d', '--name', 'till', '--network', 'counters', ALPINE, 'sleep', '3600')).toMatchObject({ code: 0 });
    for (let round = 0; round < 2; round++) {
      expect(await docker('run', '-d', '--name', 'counter', '--network', 'counters', '-p', `${port}:6379`, REDIS)).toMatchObject({ code: 0 });
      const ping = () => run(['timeout', '1', 'bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${port}; echo PING >&3; head -1 <&3`]);
      let answered = false;
      for (const until = Date.now() + 10_000; !answered && Date.now() < until;) answered = (await ping()).output.includes('PONG');
      expect(answered).toBe(true);
      expect(await docker('rm', '-f', 'counter')).toMatchObject({ code: 0 });
    }
    await docker('rm', '-f', 'till');
    await docker('network', 'rm', 'counters');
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
    await engines.settle(trash);
    expect(await ask('GET bread')).toBe('');
    for (const local of checkouts) local.attachment.state = 'ready';
    engines = make();
    await engines.look();
    expect(await docker('compose', 'up', '-d')).toMatchObject({ code: 0 });
    expect(await eventually(async () => await ask('GET bread') === '$1\r\n7\r\n')).toBe(true);
  }, 8 * MINUTES);

  test('one an earlier release’s rules started goes on or is ended, as they need, and its database and a declared service come back', async () => {
    const { strength } = sandbox, started: string[] = [], file = join(await engineFolder('riverbend-bakery'), 'engine.json');
    if (!strength) throw new Error('No boundary applies');
    expect((await docker('run', '-d', '--name', 'till', '-v', 'till:/data', REDIS)).code).toBe(0);
    const asked = (...argv: string[]) => docker('exec', 'till', 'redis-cli', ...argv).then(({ output }) => output.trim());
    await eventually(async () => await asked('ping') === 'PONG');
    expect([await asked('set', 'bread', 'rye'), await asked('save')]).toEqual(['OK', 'OK']);
    const since = () => docker('inspect', '-f', '{{.Id}} {{.State.StartedAt}}', 'till').then(({ output }) => output.trim().split(' '));
    const record = async (path: string, by: BoundaryStrength) => writeFile(path, JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(path, 'utf8'))), strength: by }));
    const renewal = new BoundaryRenewal({
      environmentRoot: state, engines, terminals: { announceEnding: () => {}, keepLast: async () => {} }, endBrowsers: async () => {}, changed: () => {},
      checkouts: () => checkouts.map(({ attachment: { projectId, workspaceId }, rootPath }) => ({ projectId, workspaceId, rootPath })),
      // A service that needs the database: it is there again before the service starts.
      services: { start: async (_workspaceId, name) => { started.push(`${name} finds ${await asked('get', 'bread')}`); }, startAttached: async () => {} },
    });
    /** The engine and a declared service, as a release with the rules of `by` left them. */
    const leftBy = async (by: BoundaryStrength) => {
      const broker = await daemonClientForProject(storefront.rootPath);
      await broker.request({ op: 'start', owner: 'gitspace:storefront:service:shop', spec: { name: 'gitspace-svc-storefront-shop', application: '/bin/sleep', args: ['600'], cwd: storefront.rootPath, env: { PATH: '/usr/bin:/bin' }, inheritEnv: false, pty: false, restart: 'no', persist: true, detached: false } });
      for (const name of await readdir(supervisorHome())) if (await readFile(join(supervisorHome(), name, 'broker.json'), 'utf8').then(text => text.includes(storefront.rootPath), () => false)) await record(join(supervisorHome(), name, 'broker.json'), by);
      await closeDaemonClients();
      await record(file, by);
    };
    const docks = (kind: 'outside' | 'older') => reportedDocker(reportedMachineFeatures(), kind);

    // Rules that keep in as much: both go on and are named, until someone asks for the new ones.
    const before = await since();
    await leftBy({ ...strength, build: 'an earlier release' });
    await allInside(strength);
    await renewal.run();
    expect([await since(), docks('older'), started]).toEqual([before, ['riverbend-bakery'], []]);
    renewal.endNow();
    await renewal.run();
    const renewed = await since();
    expect([renewed[0], docks('older'), started]).toEqual([before[0], [], ['shop finds rye']]);
    expect(renewed[1]).not.toBe(before[1]);

    // Rules that keep in less: ended once the command at work with the database is done, without anybody asking.
    await leftBy({ level: 'full', rules: strength.rules - 1, build: 'an earlier release' });
    await allInside({ level: 'full', rules: strength.rules - 1, build: 'an earlier release' });
    const working = bash('docker exec till redis-cli get bread; while [ ! -f finish ]; do sleep 0.1; done; docker exec till redis-cli get bread');
    await closeDaemonClients();
    await eventually(async () => (await brokersWith(() => true)).some(({ live }) => live.some(({ name }) => name.startsWith('exec-'))));
    for (const { directory } of await brokersWith(() => true)) await record(join(directory, 'broker.json'), { level: 'full', rules: strength.rules - 1, build: 'an earlier release' });
    const ending = renewal.run();
    await eventually(async () => docks('outside').length > 0);
    await Bun.sleep(1_500);
    expect([await since(), docks('outside')]).toEqual([renewed, ['riverbend-bakery']]);
    await writeFile(join(storefront.rootPath, 'finish'), '');
    expect(await working).toBe('Exit code: 0\nrye\nrye\n');
    await ending;
    const last = await since();
    expect([last[0], await asked('get', 'bread'), started, docks('outside'), docks('older')]).toEqual([before[0], 'rye', ['shop finds rye', 'shop finds rye'], [], []]);
    expect(last[1]).not.toBe(renewed[1]);
    expect(await bash('echo "error during connect: unexpected EOF"; false')).toContain('This project’s Docker was just started again');
    renewal.stop();
    await docker('rm', '-f', '-v', 'till');
    await docker('volume', 'rm', 'till');
    await rm(join(storefront.rootPath, 'finish'));
  }, 8 * MINUTES);

  test('a checkout that goes stops its Compose containers, and one that comes back finds its volumes; a week later they go', async () => {
    const compose = join(storefront.rootPath, 'docker-compose.yml');
    await writeFile(compose, (await readFile(compose, 'utf8')).replace('    image:', '    restart: always\n    image:'));
    expect(await docker('compose', 'up', '-d')).toMatchObject({ code: 0 });
    expect((await docker('compose', 'exec', '-T', 'basket', 'redis-cli', 'set', 'rolls', '12')).output).toContain('OK');
    await docker('run', '--rm', '-v', `${storefront.rootPath}:/app`, ALPINE, 'sh', '-c', 'mkdir -m 700 /app/data; touch /app/data/rows; chown -R 999 /app/data');
    expect(await rm(join(storefront.rootPath, 'data'), { recursive: true }).then(() => 'gone', () => 'refused')).toBe('refused');
    if (!checkouts.includes(kitchen)) checkouts.push(kitchen);
    const inKitchen = async (...argv: string[]) => (await run(['docker', ...argv], kitchen)).output;
    const goes = async () => {
      storefront.attachment.state = 'detached';
      await engines.settle(trash);
      await engines.leave('riverbend-bakery', storefront.rootPath);
      checkouts.splice(checkouts.indexOf(storefront), 1);
    };
    const back = () => { storefront.attachment.state = 'ready'; checkouts.unshift(storefront); };
    try {
      await goes();
      await rm(join(storefront.rootPath, 'data'), { recursive: true });
      // Another workspace of the project starts the engine again: what restarts by itself stays stopped.
      await engines.renew('riverbend-bakery');
      expect(await inKitchen('ps', '-q')).toBe('');
      expect(await inKitchen('volume', 'ls', '-q')).toContain('basketdata');
      back();
      expect(await docker('compose', 'up', '-d')).toMatchObject({ code: 0 });
      expect((await docker('compose', 'exec', '-T', 'basket', 'redis-cli', 'get', 'rolls')).output).toContain('12');
      // Here again after the week, it keeps them.
      clock.ahead += WEEK;
      await engines.settle(trash);
      expect(await inKitchen('volume', 'ls', '-q')).toContain('basketdata');
      await goes();
      await engines.settle(trash);
      expect(await inKitchen('volume', 'ls', '-q')).toContain('basketdata');
      clock.ahead += WEEK;
      await engines.settle(trash);
      expect(await inKitchen('ps', '-aq')).toBe('');
      expect(await inKitchen('volume', 'ls', '-q')).not.toContain('basketdata');
    } finally { if (!checkouts.includes(storefront)) back(); }
  }, 8 * MINUTES);

  test('one project’s containers leave the others what every command starts with, and Docker’s programs to open', async () => {
    const { engine, client } = await programs, marker = join(storefront.rootPath, 'holding');
    const holding = engineRoot(`python3 -c '${HOLD_NAMESPACES}' ${marker}`);
    try {
      expect(await eventually(async () => existsSync(marker))).toBe(true);
      expect(await bash('echo open', ledger)).toBe('Exit code: 0\nopen\n');
      expect(await run(['docker', 'images', '-q'], ledger)).toMatchObject({ code: 0 });
    } finally { await rm(marker, { force: true }); }
    const held = Number(/^held (\d+)$/mu.exec((await holding).output)?.[1]);
    expect(held).toBeGreaterThan(8);
    expect(held).toBeLessThanOrEqual(512);
    const shared = [join(engine, 'runc'), join(engine, 'dockerd')];
    expect((await engineRoot(`python3 -c '${TAKE_LEASE}' ${shared.join(' ')}`)).output).toBe(shared.map(path => `${path} 22\n`).join(''));
    expect(await run(['python3', '-c', TAKE_LEASE, join(client, 'docker')])).toEqual({ code: 0, output: `${join(client, 'docker')} 22\n` });
  }, 5 * MINUTES);

  // Leaves 300 MB of the disk these tests run on: only where that is asked for.
  test.skipIf(process.env.GITSPACE_MAY_FILL_DISK !== '1').each(['its checkout', 'a volume, as another user'])('a project that fills the disk in %s loses its engine and is told; another’s go on', async place => {
    // A new engine for the project, which has not been told yet.
    for (const local of checkouts) if (local !== ledger) local.attachment.state = 'detached';
    await engines.settle(trash);
    for (const local of checkouts) local.attachment.state = 'ready';
    await engines.start('riverbend-bakery');
    expect(await run(['docker', 'run', '-d', '--name', 'register', REDIS], ledger)).toMatchObject({ code: 0 });
    expect(await docker('run', '-d', '--name', 'oven', '-v', 'flour:/flour', ALPINE, 'sleep', '3600')).toMatchObject({ code: 0 });
    const fill = (path: string) => `fallocate -l $(( ($(df -k ${path} | tail -1 | awk '{print $4}') - 300000) * 1024 )) ${path}/big`;
    try {
      if (place === 'its checkout') expect(await bash(fill('.'))).toStartWith('Exit code: 0');
      else expect(await docker('exec', 'oven', 'sh', '-c', `${fill('/flour')} && chown -R 999 /flour && chmod 700 /flour`)).toMatchObject({ code: 0 });
      let told = '';
      expect(await eventually(async () => { told = (await docker('ps')).output; return told.includes('most of the room'); })).toBe(true);
      expect(told).toContain('this project took most of the room that was left on its disk, so its containers were stopped');
      // The other project's container never stopped, and it can start more.
      expect(await run(['docker', 'inspect', '-f', '{{.State.Running}}', 'register'], ledger)).toEqual({ code: 0, output: 'true\n' });
      expect(await run(['docker', 'run', '--rm', REDIS, 'echo', 'open'], ledger)).toEqual({ code: 0, output: 'open\n' });
      // Told once, the project gets its engine back to delete what it doesn't need.
      expect(await eventually(async () => (await docker('rm', '-f', 'oven')).code === 0)).toBe(true);
      expect(await docker('volume', 'rm', '-f', 'flour')).toMatchObject({ code: 0 });
    } finally {
      await rm(join(storefront.rootPath, 'big'), { force: true });
      await run(['docker', 'rm', '-f', 'register'], ledger);
    }
  }, 8 * MINUTES);

  test('an engine nothing uses ends by itself, one with a container doesn’t, and a request starts it again', async () => {
    const folder = await engineFolder('crumb-co');
    for (const local of checkouts) if (local === ledger) local.attachment.state = 'detached';
    await engines.settle(trash);
    ledger.attachment.state = 'ready';
    idle.seconds = 5;
    engines = make();
    await engines.look();
    // A boundary made in the last five seconds is used again as it is, without asking for the engine.
    await engines.start('crumb-co');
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

  test('two workspaces whose Compose files have one name share its volumes, also what an archived one left, which stay while the other has them', async () => {
    // Docker keeps the real time of a container's start.
    clock.ahead = 0;
    const shop = `name: till\nservices:\n  till:\n    image: ${REDIS}\n    volumes: ["coins:/data"]\nvolumes:\n  coins:\n`;
    for (const { rootPath } of [storefront, kitchen]) { await mkdir(join(rootPath, 'till'), { recursive: true }); await writeFile(join(rootPath, 'till/compose.yml'), shop); }
    const till = (local: typeof kitchen, ...argv: string[]) => run(['docker', 'compose', '-f', join(local.rootPath, 'till/compose.yml'), ...argv], local);
    expect(await till(storefront, 'up', '-d')).toMatchObject({ code: 0 });
    expect((await till(storefront, 'exec', '-T', 'till', 'redis-cli', 'set', 'cents', '50')).output).toContain('OK');
    await engines.leave('riverbend-bakery', storefront.rootPath);
    checkouts.splice(checkouts.indexOf(storefront), 1);
    try {
      expect(await till(kitchen, 'up', '-d')).toMatchObject({ code: 0 });
      expect((await till(kitchen, 'exec', '-T', 'till', 'redis-cli', 'get', 'cents')).output).toContain('50');
      // Not running just then, it is the other workspace's all the same.
      await till(kitchen, 'stop');
      clock.ahead += WEEK;
      await engines.settle(trash);
      expect(await till(kitchen, 'up', '-d')).toMatchObject({ code: 0 });
      expect((await till(kitchen, 'exec', '-T', 'till', 'redis-cli', 'get', 'cents')).output).toContain('50');
    } finally { checkouts.unshift(storefront); await till(kitchen, 'down', '-v'); }
  }, 5 * MINUTES);

  test('a project’s last checkout finds all its containers kept when it comes back, and a week without one takes it along, and nothing of another’s', async () => {
    const folder = await engineFolder('crumb-co'), inLedger = (...argv: string[]) => run(['docker', 'compose', ...argv], ledger);
    await writeFile(join(ledger.rootPath, 'compose.yml'), `services:\n  books:\n    image: ${REDIS}\n    volumes: ["pages:/data"]\nvolumes:\n  pages:\n`);
    expect(await inLedger('up', '-d')).toMatchObject({ code: 0 });
    expect((await inLedger('exec', '-T', 'books', 'redis-cli', 'set', 'page', '9')).output).toContain('OK');
    const goes = async () => {
      ledger.attachment.state = 'detached';
      await engines.settle(trash);
      await engines.leave('crumb-co', ledger.rootPath);
      checkouts.splice(checkouts.indexOf(ledger), 1);
      await engines.settle(trash);
    };
    const back = () => { ledger.attachment.state = 'ready'; checkouts.push(ledger); };
    try {
      await goes();
      // GitSpace is started anew meanwhile; the week began when the checkout left.
      clock.ahead += WEEK / 2;
      engines = make();
      await engines.look();
      await engines.settle(trash);
      back();
      // A boundary made in the last five seconds is used again as it is, without asking for the engine.
      await engines.start('crumb-co');
      expect(await inLedger('up', '-d', '--pull', 'never')).toMatchObject({ code: 0 });
      expect((await inLedger('exec', '-T', 'books', 'redis-cli', 'get', 'page')).output).toContain('9');
      await goes();
      clock.ahead += WEEK / 2;
      engines = make();
      await engines.look();
      await engines.settle(trash);
      expect(existsSync(folder)).toBe(true);
      clock.ahead += WEEK / 2;
      // GitSpace stops meanwhile, and which checkouts there are is no longer known: nothing goes.
      const kitchens = () => [{ projectId: 'riverbend-bakery', rootPath: storefront.rootPath, open: true }, { projectId: 'riverbend-bakery', rootPath: kitchen.rootPath, open: true }];
      let asked = 0;
      const closing = make({ checkouts: () => asked++ ? null : kitchens() });
      await closing.look();
      await closing.settle(trash);
      expect(asked).toBeGreaterThan(1);
      expect(existsSync(folder)).toBe(true);
      // The checkout arrives when its week was found to be over and its files are being made ready to go: they stay.
      let arrived = false;
      const crowded = make({ checkouts: () => [...kitchens(), ...arrived ? [{ projectId: 'crumb-co', rootPath: ledger.rootPath, open: true }] : []] });
      await crowded.look();
      const launcherPath = sandbox.launcherPath.bind(sandbox);
      const deleting = spyOn(sandbox, 'launcherPath').mockImplementation(() => { arrived = true; return launcherPath(); });
      await crowded.settle(trash).finally(() => deleting.mockRestore());
      expect(arrived).toBe(true);
      expect(existsSync(folder)).toBe(true);
      await engines.settle(trash);
      expect(existsSync(folder)).toBe(false);
      expect((await docker('images', '-q')).output).not.toBe('');
    } finally { if (!checkouts.includes(ledger)) back(); }
  }, 5 * MINUTES);
});
