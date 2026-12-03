import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { nativeAbiSchema, type NativeAbi } from '@gitspace/protocol/deployment';
import { PORTABLE_MANIFEST_FILE, portableManifestSchema, type MachineNativeFile, type PortableFile, type PortableManifest } from '@gitspace/protocol/machine-release';
import { z } from 'zod';
import { currentDistributionPlatform, currentGlibcVersion, versionAtLeast } from './distribution.js';
import { createExecutableArtifactManifest, nativeHostAbi, sha256, validateExecutableArtifact } from './executable-manifest.js';
import { compileMachineBundles } from './machine-compile.js';
import { packageMachineNativeRuntime, type NativeSource, type PlatformNatives } from './native-build.js';
import { nativeFileDigest, requireBunVersion, verifyNativeFile } from './native-runtime.js';

/** Where a portable release keeps a machine generation's files. */
const MACHINE_FILES = 'machine/';

/** The native ABI a generation of `pins` needs here: on Linux the newest glibc its tools name (2.17 when they are
 * static); on macOS this host's own version, as a release built on it records. */
function pinnedNativeAbi(pins: PlatformNatives): NativeAbi {
  if (process.platform !== 'linux') return nativeHostAbi();
  let minimumVersion = '2.17';
  for (const pin of [pins.rg, pins['git-lfs']]) if (pin.abi.os === 'linux' && pin.abi.glibc && versionAtLeast(pin.abi.glibc, minimumVersion)) minimumVersion = pin.abi.glibc;
  return nativeAbiSchema.parse({ platform: 'linux', arch: process.arch, minimumVersion });
}

/**
 * Builds this host's machine generation from a portable release in `output`, a new empty directory: the release's
 * machine files (`file` answers each one's bytes, checked against the manifest), this platform's pinned natives
 * (`archive` answers each pinned upstream archive), its machine process and worker compiled for this Bun, and the
 * generation's manifest beside it (`executableManifestPath`). A release for another Bun is refused: its JavaScript and
 * bytecode are built for its own, so a machine on another Bun assembles it under the release's Bun
 * (`assembleMachineGenerationFrom`, run by that Bun).
 */
export async function assembleMachineGeneration(options: { manifest: PortableManifest; file(file: PortableFile): Promise<Uint8Array>; archive: NativeSource['archive']; output: string }) {
  const { manifest, output } = options;
  if (manifest.bunVersion !== Bun.version) throw new Error(`This release runs on Bun ${manifest.bunVersion}; this machine runs Bun ${Bun.version}`);
  const pins = manifest.natives[currentDistributionPlatform()];
  for (const file of manifest.files) {
    if (!file.path.startsWith(MACHINE_FILES)) continue;
    const bytes = await options.file(file);
    if (bytes.byteLength !== file.size) throw new Error(`Portable file ${file.path} is ${bytes.byteLength} bytes, not ${file.size}`);
    const path = join(output, file.path.slice(MACHINE_FILES.length));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }
  const native = await packageMachineNativeRuntime(output, { pins, archive: options.archive }, pinnedNativeAbi(pins));
  await compileMachineBundles(output);
  return createExecutableArtifactManifest(output, 'machine', native.abi);
}

/** The argument that makes a generation's updater (`machine-update.js`) assemble a generation instead of updating:
 * `<bun> machine-update.js assemble <inputs> <output>`. */
export const MACHINE_ASSEMBLY_COMMAND = 'assemble';

/** What `assembleMachineGenerationFrom` prints on its last line: the generation's manifest digest and tree hash. */
export const assembledGenerationSchema = z.object({
  manifestHash: z.templateLiteral(['sha256:', z.string().regex(/^[a-f0-9]{64}$/u)]),
  treeHash: z.templateLiteral(['sha256:', z.string().regex(/^[a-f0-9]{64}$/u)]),
}).strict();

/**
 * Writes what assembling `manifest` needs into `inputs`, a new directory, for a process on the release's Bun to
 * assemble without the account: the manifest (`portable.manifest.json`), the release's machine files under `files/`,
 * and this platform's pinned `rg` and `git-lfs` archives under `natives/<sha256>`. `file` and `archive` answer bytes
 * already checked against their digests (the account's verified blob store).
 */
export async function writeAssemblyInputs(inputs: string, manifest: PortableManifest, read: { file(file: PortableFile): Promise<Uint8Array>; archive(pin: MachineNativeFile): Promise<Uint8Array> }): Promise<void> {
  await mkdir(join(inputs, 'natives'), { recursive: true });
  await writeFile(join(inputs, PORTABLE_MANIFEST_FILE), JSON.stringify(manifest));
  for (const file of manifest.files) {
    if (!file.path.startsWith(MACHINE_FILES)) continue;
    const path = join(inputs, 'files', file.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, await read.file(file), { flag: 'wx' });
  }
  const pins = manifest.natives[currentDistributionPlatform()];
  for (const pin of [pins.rg, pins['git-lfs']]) await writeFile(join(inputs, 'natives', pin.sha256), await read.archive(pin));
}

/** `assembleMachineGeneration` from what `writeAssemblyInputs` wrote, then the generation checked against its manifest
 * on this Bun. */
export async function assembleMachineGenerationFrom(inputs: string, output: string): Promise<z.infer<typeof assembledGenerationSchema>> {
  const manifest = portableManifestSchema.parse(JSON.parse(await readFile(join(inputs, PORTABLE_MANIFEST_FILE), 'utf8')));
  const built = await assembleMachineGeneration({
    manifest, output,
    file: async file => new Uint8Array(await readFile(join(inputs, 'files', file.path))),
    archive: async pin => new Response(new Uint8Array(await readFile(join(inputs, 'natives', pin.sha256)))),
  });
  await validateExecutableArtifact(output, { target: 'machine', hash: built.manifest.treeHash, manifestHash: built.manifestHash });
  return { manifestHash: built.manifestHash, treeHash: built.manifest.treeHash };
}

/** This host's macOS version (`sw_vers -productVersion`). */
function currentMacosVersion(): string {
  const result = Bun.spawnSync(['sw_vers', '-productVersion'], { stdout: 'pipe', stderr: 'pipe' });
  const version = /^(\d+(?:\.\d+){0,2})\s*$/u.exec(new TextDecoder().decode(result.stdout))?.[1];
  if (result.exitCode !== 0 || !version) throw new Error('Cannot read this Mac\'s macOS version (sw_vers -productVersion)');
  return version;
}

/** Refuses a native this host's OS cannot run: its pinned ABI floor (a glibc version on Linux, a macOS version on
 * macOS) is newer than this host's. */
export function requireNativeFloor(name: string, native: MachineNativeFile): void {
  const { abi } = native;
  if (abi.os !== process.platform) throw new Error(`${name} ${native.version} is built for ${abi.os}; this machine runs ${process.platform}`);
  if (abi.os === 'linux') {
    if (abi.glibc === null) return;
    const glibc = currentGlibcVersion();
    if (!versionAtLeast(glibc, abi.glibc)) throw new Error(`${name} ${native.version} needs glibc ${abi.glibc} or newer; this machine has glibc ${glibc}. Upgrade this computer's Linux to take this release.`);
    return;
  }
  const macos = currentMacosVersion();
  if (!versionAtLeast(macos, abi.macos)) throw new Error(`${name} ${native.version} needs macOS ${abi.macos} or newer; this Mac runs macOS ${macos}. Upgrade macOS to take this release.`);
}

/**
 * Installs the pinned Bun `pin` at `destination` from `archive`, its upstream archive's bytes: the archive is checked
 * against the pin's SHA-256 and size, its `member` unpacked with `unzip` (as the account's installer does), the
 * executable checked against the pin, made executable, and run: it must answer `pin.version`. `destination` is written
 * only once every check passed.
 */
export async function installPinnedBun(pin: MachineNativeFile, archive: Uint8Array, destination: string): Promise<void> {
  requireNativeFloor('Bun', pin);
  if (archive.byteLength !== pin.size || sha256(archive) !== `sha256:${pin.sha256}`) throw new Error(`The account's copy of ${pin.url} does not match its pinned SHA-256 and size`);
  if (!Bun.which('unzip')) throw new Error('unzip is required to unpack Bun. Install unzip, then this machine takes the release on its next update.');
  await mkdir(dirname(destination), { recursive: true });
  const scratch = await mkdtemp(join(dirname(destination), '.bun-'));
  try {
    const zip = join(scratch, 'bun.zip');
    const unpacked = join(scratch, 'bun');
    await writeFile(zip, archive);
    const child = Bun.spawn(['unzip', '-p', zip, pin.member], { stdout: Bun.file(unpacked), stderr: 'pipe' });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`The Bun archive has no ${pin.member}: ${stderr.trim()}`);
    await chmod(unpacked, 0o755);
    const unpackedDigest = await nativeFileDigest(unpacked);
    if (unpackedDigest.sha256 !== pin.executable.sha256 || unpackedDigest.size !== pin.executable.size) throw new Error(`Bun ${pin.version} unpacked from ${pin.url} does not match its pinned SHA-256 and size`);
    await requireBunVersion(unpacked, pin.version);
    await rename(unpacked, destination);
    await verifyNativeFile(destination, pin.executable);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** A machine runtime's `host.js`, as `gitspace machine setup` and a machine taking a release for another Bun write it:
 * starts the machine host of the generation installed beside it (`machine/`), with that generation's manifest digest
 * as the host's trust anchor. */
export function machineRuntimeHostEntry(manifestHash: string): string {
  return [
    '// Written by gitspace machine setup: starts the machine host of the generation installed beside this file, loaded',
    '// from where it was installed (a runtime path, so imported dynamically).',
    'process.env.GITSPACE_BUNDLE_ROOT ??= import.meta.dir;',
    `process.env.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH ??= ${JSON.stringify(manifestHash)};`,
    "const { startMachineHost } = await import('./machine/machine-bootstrap.js');",
    'await startMachineHost();',
    '',
  ].join('\n');
}
