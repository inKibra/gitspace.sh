// What a machine needs to run container engines (`container-engines.ts`): Docker's own programs, which GitSpace downloads
// into its folder and never as a service of the computer, and a few of the system's, which an administrator installs once
// (`gitspace machine allow-docker`).
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, chmod, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

interface Pin { readonly url: string; readonly sha256: string }
interface ProgramPins { readonly docker: Pin; readonly compose: Pin; readonly buildx: Pin }
const docker = (arch: string, sha256: string): Pin => ({ url: `https://download.docker.com/linux/static/stable/${arch}/docker-29.10.2.tgz`, sha256 });
const compose = (arch: string, sha256: string): Pin => ({ url: `https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-${arch}`, sha256 });
const buildx = (arch: string, sha256: string): Pin => ({ url: `https://github.com/docker/buildx/releases/download/v0.39.1/buildx-v0.39.1.linux-${arch}`, sha256 });
export const CONTAINER_PROGRAMS: Readonly<Record<'x64' | 'arm64', ProgramPins>> = {
  x64: {
    docker: docker('x86_64', '6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9'),
    compose: compose('x86_64', 'cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359'),
    buildx: buildx('amd64', '903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4'),
  },
  arm64: {
    docker: docker('aarch64', '99b00c61e432feedd1c723fb95c9d8b639e7d46948d527346764f467611d205f'),
    compose: compose('aarch64', 'e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce'),
    buildx: buildx('arm64', '05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8'),
  },
};
/** What the engine runs; `client` and `plugins` are what a workspace's commands run. */
const ENGINE = ['dockerd', 'containerd', 'containerd-shim-runc-v2', 'runc', 'docker-proxy', 'docker-init'];

/** Docker's programs in one folder, which every engine and workspace only reads. */
export interface ContainerPrograms { readonly root: string; readonly engine: string; readonly client: string; readonly plugins: string }

const programsRoot = (environmentRoot: string) => join(environmentRoot, 'docker');
const programsAt = (root: string): ContainerPrograms => ({ root, engine: join(root, 'engine'), client: join(root, 'client'), plugins: join(root, 'plugins') });
const present = (path: string, mode = constants.F_OK) => access(path, mode).then(() => true, () => false);

function pins(): ProgramPins | null {
  return process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64') ? CONTAINER_PROGRAMS[process.arch] : null;
}
/** The folder of this build's versions, whether they are there or not. */
function currentPrograms(environmentRoot: string, wanted: ProgramPins): ContainerPrograms {
  return programsAt(join(programsRoot(environmentRoot), createHash('sha256').update(JSON.stringify(wanted)).digest('hex').slice(0, 12)));
}

const VERSION = /^[0-9a-f]{12}$/u;
/** `older`: an earlier build's, which serve until this build's are here. */
export interface InstalledContainerPrograms { readonly programs: ContainerPrograms; readonly older: boolean }
/** The programs an engine starts from here; null on a machine never set up for containers. */
export async function installedContainerPrograms(environmentRoot: string): Promise<InstalledContainerPrograms | null> {
  const wanted = pins();
  if (wanted === null) return null;
  const programs = currentPrograms(environmentRoot, wanted);
  if (await present(programs.root)) return { programs, older: false };
  const other = (await readdir(programsRoot(environmentRoot)).catch(() => [])).find(name => VERSION.test(name));
  return other === undefined ? null : { programs: programsAt(join(programsRoot(environmentRoot), other)), older: true };
}

async function download(pin: Pin, path: string): Promise<void> {
  const response = await fetch(pin.url);
  if (!response.ok) throw new Error(`${pin.url} answered HTTP ${response.status}`);
  await Bun.write(path, response);
  const digest = createHash('sha256');
  await pipeline(createReadStream(path), digest);
  if (digest.digest('hex') !== pin.sha256) throw new Error(`${pin.url} is not the file this release of GitSpace knows, so it was not used`);
}

/** Downloads this build's versions, checked against their digests, unless they are there (about 180 MB, 290 MB on the
 * disk). `wanted`: other files than Docker's, for tests. */
export async function installContainerPrograms(environmentRoot: string, wanted = pins()): Promise<ContainerPrograms> {
  if (wanted === null) throw new Error(`Docker’s programs run on Linux on x64 and arm64, not on ${process.platform} ${process.arch}`);
  const programs = currentPrograms(environmentRoot, wanted);
  if (await present(programs.root)) return programs;
  const staged = programsAt(join(programsRoot(environmentRoot), `new-${randomUUID()}`));
  try {
    for (const folder of [staged.engine, staged.client, staged.plugins]) await mkdir(folder, { recursive: true, mode: 0o700 });
    const archive = join(staged.root, basename(wanted.docker.url));
    await Promise.all([download(wanted.docker, archive), download(wanted.compose, join(staged.plugins, 'docker-compose')), download(wanted.buildx, join(staged.plugins, 'docker-buildx'))]);
    const unpack = async (folder: string, names: readonly string[]) => {
      const child = Bun.spawn(['tar', '-xzf', archive, '-C', folder, '--strip-components=1', '--no-same-owner', ...names.map(name => `docker/${name}`)], { env: { PATH: '/usr/bin:/bin' }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
      if (await child.exited !== 0) throw new Error(`Docker’s programs could not be unpacked: ${(await new Response(child.stderr).text()).trim()}`);
    };
    await unpack(staged.engine, ENGINE);
    await unpack(staged.client, ['docker']);
    for (const name of await readdir(staged.plugins)) await chmod(join(staged.plugins, name), 0o755);
    await rm(archive);
    await rename(staged.root, programs.root).catch(async (error: unknown) => { if (!await present(programs.root)) throw error; });
    return programs;
  } finally { await rm(staged.root, { recursive: true, force: true }); }
}

/** Deletes versions no engine here uses, once this build's are here. */
export async function removeOldContainerPrograms(environmentRoot: string, used: ReadonlySet<string>): Promise<void> {
  const installed = await installedContainerPrograms(environmentRoot);
  if (!installed || installed.older) return;
  for (const name of await readdir(programsRoot(environmentRoot))) {
    const root = join(programsRoot(environmentRoot), name);
    if (VERSION.test(name) && root !== installed.programs.root && !used.has(root)) await rm(root, { recursive: true, force: true });
  }
}

/** Ids the system gives this user besides its own, for the other users inside containers. */
export interface ExtraIds { readonly start: number; readonly count: number }
/** Containers use ids up to 65534. */
export const IDS_NEEDED = 65_536;
/** The first range `text` (`/etc/subuid` or `/etc/subgid`) gives `user` that is large enough. */
export function extraIds(text: string, user: string, uid: number): ExtraIds | null {
  for (const line of text.split('\n')) {
    const [name, start, count] = line.trim().split(':');
    if ((name === user || name === String(uid)) && Number(count) >= IDS_NEEDED && Number(start) > 0) return { start: Number(start), count: IDS_NEEDED };
  }
  return null;
}
/** Where a new range can start: after every other. */
export function freeIds(...texts: readonly string[]): number {
  const ends = texts.flatMap(text => text.split('\n').map(line => { const [, start, count] = line.split(':'); return Number(start) + Number(count); }).filter(Number.isFinite));
  return Math.max(100_000, ...ends);
}

/** The system's part. `packages`: programs that are missing, by their Debian and Ubuntu package. */
export interface ContainerSystem { readonly packages: readonly string[]; readonly users: ExtraIds | null; readonly groups: ExtraIds | null }
export async function containerSystem(): Promise<ContainerSystem> {
  const needs: Readonly<Record<string, readonly string[]>> = { uidmap: ['/usr/bin/newuidmap', '/usr/bin/newgidmap'], slirp4netns: ['/usr/bin/slirp4netns'], iptables: ['/usr/sbin/iptables'] };
  const missing = await Promise.all(Object.entries(needs).map(async ([name, paths]) => (await Promise.all(paths.map(path => present(path, constants.X_OK)))).every(Boolean) ? [] : [name]));
  const { username, uid } = userInfo();
  const [users, groups] = await Promise.all(['/etc/subuid', '/etc/subgid'].map(path => readFile(path, 'utf8').then(text => extraIds(text, username, uid), () => null)));
  return { packages: missing.flat(), users: users ?? null, groups: groups ?? null };
}
