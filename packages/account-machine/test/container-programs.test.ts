import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { reportedContainers } from '@gitspace/protocol/deployment';
import { CommandSandbox, configureCommandSandbox } from '@gitspace/supervisor';
import { reportedMachineFeatures } from '../src/command-sandbox.js';
import { ContainerEngines } from '../src/container-engines.js';
import { extraIds, freeIds, installContainerPrograms, type InstalledContainerPrograms } from '../src/container-programs.js';

const folders: string[] = [];
const folder = async () => { const made = await mkdtemp(join(tmpdir(), 'gitspace-containers-')); folders.push(made); return made; };
afterEach(async () => {
  configureCommandSandbox(null);
  for (const made of folders.splice(0)) await rm(made, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** Docker's three downloads as small files, served here. */
async function published() {
  const files = await folder();
  await mkdir(join(files, 'docker'));
  for (const name of ['docker', 'dockerd', 'containerd', 'containerd-shim-runc-v2', 'runc', 'docker-proxy', 'docker-init', 'ctr']) await writeFile(join(files, 'docker', name), `#!/bin/sh\necho ${name}\n`, { mode: 0o755 });
  expect(await Bun.spawn(['tar', '-czf', join(files, 'docker.tgz'), '-C', files, 'docker']).exited).toBe(0);
  for (const name of ['compose', 'buildx']) await writeFile(join(files, name), `#!/bin/sh\necho ${name}\n`);
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => new Response(Bun.file(join(files, basename(new URL(request.url).pathname)))) });
  const pin = async (name: string) => ({ url: `http://127.0.0.1:${server.port}/${name}`, sha256: sha256(await readFile(join(files, name))) });
  return { server, pins: { docker: await pin('docker.tgz'), compose: await pin('compose'), buildx: await pin('buildx') } };
}

test.skipIf(process.platform !== 'linux')('Docker’s programs are kept apart: what engines run, and what a workspace’s commands do', async () => {
  const { server, pins } = await published(), root = await folder();
  try {
    const programs = await installContainerPrograms(root, pins);
    expect((await readdir(programs.engine)).sort()).toEqual(['containerd', 'containerd-shim-runc-v2', 'docker-init', 'docker-proxy', 'dockerd', 'runc']);
    expect(await readdir(programs.client)).toEqual(['docker']);
    expect((await readdir(programs.plugins)).sort()).toEqual(['docker-buildx', 'docker-compose']);
    for (const path of [join(programs.client, 'docker'), join(programs.plugins, 'docker-compose')]) expect((await stat(path)).mode & 0o111).toBe(0o111);
    // Once: the second time nothing is fetched.
    await server.stop(true);
    expect(await installContainerPrograms(root, pins)).toEqual(programs);
  } finally { await server.stop(true); }
});

test.skipIf(process.platform !== 'linux')('a download that isn’t the file this release knows is never kept', async () => {
  const { server, pins } = await published(), root = await folder();
  try {
    await expect(installContainerPrograms(root, { ...pins, buildx: { ...pins.buildx, sha256: pins.compose.sha256 } })).rejects.toThrow('is not the file this release of GitSpace knows');
    expect(await readdir(join(root, 'docker'))).toEqual([]);
  } finally { await server.stop(true); }
});

test('a user’s ids are the first range large enough, by name or number, and a new one overlaps nobody’s', () => {
  const text = 'theo:100000:65536\nmaya:165536:1000\nmaya:200000:131072\n1007:400000:65536\n';
  expect(extraIds(text, 'maya', 1000)).toEqual({ start: 200_000, count: 65_536 });
  expect(extraIds(text, 'sam', 1007)).toEqual({ start: 400_000, count: 65_536 });
  expect(extraIds(text, 'ines', 1008)).toBeNull();
  expect(freeIds(text, 'theo:900000:10\n')).toBe(900_010);
  expect(freeIds('')).toBe(100_000);
});

test.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('a machine says whether projects get a Docker: only in the whole sandbox, and once it is set up', async () => {
  const environmentRoot = await folder();
  const whole = { namespaces: true, landlock: 7, sockets: true, seatbelt: false }, partial = { ...whole, namespaces: false };
  const options = { environmentRoot, workspaceOf: () => null, checkoutRoots: () => [], temporaryFolder: async () => environmentRoot, shared: [] };
  let measured: typeof whole & { restricted?: boolean } = whole, setting: 'on' | 'off' = 'on', packages: string[] = ['uidmap'];
  let installed: InstalledContainerPrograms | null = null;
  const ids = { start: 100_000, count: 65_536 };
  const start = () => new ContainerEngines({ environmentRoot, sandbox: () => new CommandSandbox({ ...options, measured, setting }), checkouts: () => [], programs: async () => installed, system: async () => ({ packages, users: ids, groups: ids }) });
  const engines = start();
  const told = () => reportedContainers(reportedMachineFeatures('full', environmentRoot));
  expect(told()).toBeNull();
  expect(await engines.look()).toBe(true);
  expect([engines.of('riverbend-bakery'), told()]).toEqual(['setup', 'setup']);
  expect(await engines.look()).toBe(false);
  packages = [];
  installed = { programs: { root: '/r', engine: '/r/engine', client: '/r/client', plugins: '/r/plugins' }, older: false };
  // `gitspace machine allow-docker` looks first, in a process of its own: the machine's own look is still news.
  expect(await start().look()).toBe(true);
  expect(await engines.look()).toBe(true);
  expect(await engines.look()).toBe(false);
  expect(told()).toBe('ready');
  const [mine, theirs] = [engines.of('riverbend-bakery'), engines.of('crumb-co')];
  expect(mine).toMatchObject({ client: '/r/client', plugins: '/r/plugins' });
  expect(mine).not.toEqual(theirs);
  // With less than the whole sandbox an engine's own walls can't be made either.
  measured = partial;
  await engines.look();
  expect([engines.of('riverbend-bakery'), told()]).toEqual([undefined, null]);
  measured = { ...partial, restricted: true };
  await engines.look();
  expect(told()).toBe('setup');
  measured = whole;
  setting = 'off';
  await engines.look();
  expect([engines.of('riverbend-bakery'), told()]).toEqual([undefined, null]);
  expect(existsSync(join(environmentRoot, 'engines'))).toBe(false);
});
