import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeAbiSchema } from '@gitspace/protocol/deployment';
import { defaultObject } from '../src/default-release.js';
import { createDefaultNativeArtifact } from '../src/default-native.js';
import { createExecutableArtifactManifest, executableManifestPath } from '../src/executable-manifest.js';

const commit = 'a'.repeat(40);
const bytes = new TextEncoder().encode('machine source');
const hash = `sha256:${defaultObject('ignored', bytes).sha256}`;
const manifest = {
  version: 1, target: 'machine', inferenceVersion: 1, entrypoint: 'machine.js',
  compatibility: { platform: 'linux', arch: 'x64', bunVersion: '1.4.0', protocolVersion: 1, nativeAbi: { platform: 'linux', arch: 'x64', minimumVersion: '2.35' } },
  treeHash: hash, files: [{ path: 'machine.js', hash, size: bytes.byteLength, mode: 420, chunks: [{ key: `objects/sha256/${hash.slice(7)}`, hash, size: bytes.byteLength }] }],
};
test('native publication refuses a platform label inconsistent with executable ABI', () => {
  expect(() => createDefaultNativeArtifact(commit, 'release-1', 'darwin-arm64', manifest)).toThrow('platform');
});

test('a machine manifest is written with the `omp: null` key machines on rc.81 and earlier require, and the default selects those bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'default-native-'));
  try {
    const directory = join(root, 'machine');
    await mkdir(directory);
    await writeFile(join(directory, 'machine.js'), 'console.log("machine");\n');
    const abi = nativeAbiSchema.parse({ platform: process.platform, arch: process.arch, minimumVersion: '2.35' });
    const built = await createExecutableArtifactManifest(directory, 'machine', abi);
    const written = await readFile(executableManifestPath(directory));
    expect(JSON.parse(written.toString('utf8'))).toMatchObject({ target: 'machine', entrypoint: 'machine.js', omp: null });
    const native = createDefaultNativeArtifact(commit, 'release-1', `${process.platform}-${process.arch}`, built.manifest);
    expect(`sha256:${native.artifact.sha256}`).toBe(built.manifestHash);
    expect(native.artifact.size).toBe(written.byteLength);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
