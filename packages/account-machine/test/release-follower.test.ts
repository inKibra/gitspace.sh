import { afterEach, describe, expect, it } from 'bun:test';
import type { Server } from 'bun';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashArtifactPath } from '@gitspace/deployment';
import { createExecutableArtifactManifest, executableManifestPath, sha256 } from '@gitspace/deployment/manifest';
import type { DeploymentStatus, ReleaseRecord } from '@gitspace/protocol';
import { EXECUTABLE_CHUNK_BYTES, reportedCommandSandbox, UPDATE_HOLD_LIMIT_MS } from '@gitspace/protocol/deployment';
import { NATIVE_UPSTREAMS, nativeMirrorKey, portableFileKey, type MachineNativeFile } from '@gitspace/protocol/machine-release';
import { currentDistributionPlatform } from '@gitspace/deployment/distribution';
import { bunFixture } from '../../deployment/test/bun-fixture.js';
import { CloudSpaceAuthorityError } from '../src/cloud-space-authority.js';
import { ReleaseFollower, type LongOperations } from '../src/release-follower.js';
import { commandSandboxReport } from '../src/command-sandbox.js';
import type { GitWorktreeClock } from '../src/git-worktree-watch.js';
import { releaseObjectKeys } from '../src/release-objects.js';
import type { EnvironmentLaunchRequest, EnvironmentStatus } from '../src/replacement-environment.js';

const roots: string[] = [];
const servers: Server<undefined>[] = [];
const originalHostHash = process.env.GITSPACE_HOST_HASH;
afterEach(() => {
  if (originalHostHash === undefined) delete process.env.GITSPACE_HOST_HASH;
  else process.env.GITSPACE_HOST_HASH = originalHostHash;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const server of servers.splice(0)) server.stop(true);
});

function hashOf(bytes: Uint8Array): `sha256:${string}` {
  return `sha256:${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}`;
}

function release(sha: string, machine: { key: string; hash: `sha256:${string}`; size: number } | null, frontend: { key: string; hash: `sha256:${string}`; size: number } | null): ReleaseRecord {
  return {
    sha,
    label: `release ${sha}`,
    source: { kind: 'workspace', workspaceId: 'workspace-a', commit: 'a'.repeat(40), uncommittedFiles: 0 },
    builtBy: 'machine-a',
    createdAt: new Date().toISOString(),
    artifacts: { worker: null, machine, frontend },
    worker: null,
    status: { worker: 'skipped', frontend: frontend ? 'applied' : 'skipped', machines: {} },
    error: null,
  };
}

interface FakeHost {
  url: string;
  token: string;
  launches: EnvironmentLaunchRequest[];
  /** Settles at the host's first launch request. */
  launched: Promise<void>;
  channels: Array<'machine' | 'frontend'>;
  status: EnvironmentStatus;
  answer: 'applied' | 'failed';
}

function fakeHost(answer: 'applied' | 'failed'): FakeHost {
  const launched = Promise.withResolvers<void>();
  const host: FakeHost = {
    url: '',
    token: 'control-token',
    launches: [],
    launched: launched.promise,
    channels: [],
    status: { machineHash: null, frontendHash: null, machineReleaseSha: null, frontendReleaseSha: null, lastLaunch: null },
    answer,
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (request.headers.get('authorization') !== `Bearer ${host.token}`) return Response.json({ error: 'unauthorized' }, { status: 401 });
      if (url.pathname === '/__environment/status') return Response.json(host.status);
      if (url.pathname === '/__environment/channel' && request.method === 'POST') {
        const { target } = await request.json() as { target: 'machine' | 'frontend' };
        host.channels.push(target);
        const hash = target === 'machine' ? hashOf(new TextEncoder().encode('initial-machine')) : null;
        host.status = {
          ...host.status,
          machineHash: target === 'machine' ? hash : host.status.machineHash,
          machineReleaseSha: target === 'machine' ? null : host.status.machineReleaseSha,
          frontendHash: target === 'frontend' ? null : host.status.frontendHash,
          frontendReleaseSha: target === 'frontend' ? null : host.status.frontendReleaseSha,
        };
        return Response.json({ status: 'applied', hash, error: null });
      }
      if (url.pathname === '/__environment/launch' && request.method === 'POST') {
        const input = await request.json() as EnvironmentLaunchRequest;
        host.launches.push(input);
        launched.resolve();
        const actual = await hashArtifactPath(input.path);
        if (actual !== input.hash) return Response.json({ status: 'failed', hash: input.hash, error: `hash mismatch ${actual}` }, { status: 409 });
        if (host.answer === 'failed') return Response.json({ status: 'failed', hash: input.hash, error: 'health probe failed' }, { status: 409 });
        host.status = {
          ...host.status,
          machineHash: input.target === 'machine' ? input.hash : host.status.machineHash,
          frontendHash: input.target === 'frontend' ? input.hash : host.status.frontendHash,
          machineReleaseSha: input.target === 'machine' ? input.sha : host.status.machineReleaseSha,
          frontendReleaseSha: input.target === 'frontend' ? input.sha : host.status.frontendReleaseSha,
          lastLaunch: { sha: input.sha, entrypoint: input.entrypoint, target: input.target, status: 'applied', error: null },
        };
        return Response.json({ status: 'applied', hash: input.hash, error: null });
      }
      return new Response('not found', { status: 404 });
    },
  });
  servers.push(server);
  host.url = `http://127.0.0.1:${server.port}`;
  return host;
}

function fakeAuthority(status: DeploymentStatus) {
  const reports: Array<{ sha: string; target: 'machine'; generation: string; status: 'applied' | 'failed'; error?: string }> = [];
  const channelReports: Array<{ target: 'machine'; generation: string }> = [];
  const protocols: Array<{ version: number | null; waiting?: { sha: string; since: string } }> = [];
  return {
    reports,
    channelReports,
    protocols,
    machineProtocol: async (input: { version: number | null; waiting?: { sha: string; since: string } }) => {
      protocols.push(input);
      return { version: input.version, required: 1 as const, state: 'ready' as const, releaseSha: status.desired.machine, error: null };
    },
    reportMachineChannelApplied: async (input: { target: 'machine'; generation: string }) => { channelReports.push(input); },
    deploymentStatus: async () => status,
    reportMachineApplied: async (input: { sha: string; target: 'machine'; generation: string; status: 'applied' | 'failed'; error?: string }) => {
      reports.push(input);
      const record = status.releases.find((candidate) => candidate.sha === input.sha)!;
      record.status.machines['machine-a'] = input.status;
      return record;
    },
  };
}

async function executable(sha: string, target: 'machine', files: Record<string, string | Uint8Array>) {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-executable-fixture-'));
  roots.push(root);
  const path = join(root, 'payload');
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(path, name)), { recursive: true });
    await writeFile(join(path, name), content);
  }
  const { manifest, manifestHash } = await createExecutableArtifactManifest(path, target);
  const key = releaseObjectKeys(sha)[target];
  const bytes = new Uint8Array(await readFile(executableManifestPath(path)));
  const objects: Record<string, Uint8Array> = { [key]: bytes };
  for (const file of manifest.files) {
    const content = new Uint8Array(await readFile(join(path, file.path)));
    let offset = 0;
    for (const chunk of file.chunks) {
      objects[chunk.key] = content.slice(offset, offset + chunk.size);
      offset += chunk.size;
    }
  }
  return { path, manifest, objects, artifact: { key, hash: manifestHash, size: bytes.byteLength } };
}

/** A portable release in `objects` (the account's storage): ESM bundles with their maps, and this platform's tools as
 * pinned upstream archives in the mirror. Its Bun is `bun` when given, else a pin for the Bun running the tests that
 * nothing fetches. Answers the release's portable artifact. */
async function portableRelease(root: string, sha: string, objects: Record<string, Uint8Array>, bun?: MachineNativeFile) {
  const portableKey = `releases/${sha}/portable.manifest.json`;
  const files: Record<string, string> = {
    'machine/machine.js': '// @bun\nconsole.log(import.meta.main ? "main" : "imported");\n',
    'machine/machine-worker.js': '// @bun\nconsole.log("worker");\n',
    'machine/machine.js.map': JSON.stringify({ version: 3, sources: ['../src/runtime.ts'], names: [], mappings: 'AAAA' }),
    'machine/machine-worker.js.map': JSON.stringify({ version: 3, sources: ['../src/terminal-worker.ts'], names: [], mappings: 'AAAA' }),
    'machine/host-runtime.js': 'export {};\n',
    'machine/machine-update.js': 'export {};\n',
    'machine/machine-bootstrap.js': 'export {};\n',
    'cli/gitspace.js': 'console.log("cli");\n',
  };
  const portableFiles = Object.entries(files).map(([path, content]) => {
    const bytes = new TextEncoder().encode(content);
    objects[portableFileKey(portableKey, path)] = bytes;
    return { path, sha256: hashOf(bytes).slice(7), size: bytes.byteLength };
  });
  const tool = async (name: 'rg' | 'git-lfs', version: string, answer: string) => {
    const scratch = join(root, `archive-${name}`);
    await mkdir(join(scratch, 'tool'), { recursive: true });
    const script = new TextEncoder().encode(`#!/bin/sh\necho "${answer}"\n`);
    await writeFile(join(scratch, 'tool', name), script, { mode: 0o755 });
    await Bun.$`tar -czf ${join(scratch, 'asset.tar.gz')} -C ${scratch} tool/${name}`.quiet();
    const asset = new Uint8Array(await readFile(join(scratch, 'asset.tar.gz')));
    objects[nativeMirrorKey(hashOf(asset).slice(7))] = asset;
    return { version, url: `${NATIVE_UPSTREAMS[name]}v${version}/${name}.tar.gz`, sha256: hashOf(asset).slice(7), size: asset.byteLength, member: `tool/${name}`, executable: { sha256: hashOf(script).slice(7), size: script.byteLength }, abi: { os: 'linux' as const, glibc: null } };
  };
  const pins = { bun: bun ?? { version: Bun.version, url: `${NATIVE_UPSTREAMS.bun}v/bun.zip`, sha256: 'a'.repeat(64), size: 1, member: 'bun', executable: { sha256: 'b'.repeat(64), size: 1 }, abi: { os: 'linux' as const, glibc: '2.17' } }, rg: await tool('rg', '14.1.1', 'ripgrep 14.1.1'), 'git-lfs': await tool('git-lfs', '3.8.0', 'git-lfs/3.8.0 (test)') };
  const darwin = Object.fromEntries(Object.entries(pins).map(([name, pin]) => [name, { ...pin, abi: { os: 'darwin' as const, macos: '13.0' } }]));
  const portableBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, bunVersion: pins.bun.version, files: portableFiles, natives: { 'darwin-arm64': darwin, 'darwin-x64': darwin, 'linux-arm64': pins, 'linux-x64': pins } }));
  objects[portableKey] = portableBytes;
  return { key: portableKey, hash: hashOf(portableBytes), size: portableBytes.byteLength };
}

/** A machine on Bun 0.0.1 (`bunVersion`) following `record`, a portable release whose Bun is the one running the tests,
 * with this source tree's updater as its assembler. `blobs` replaces the account's digest-checking store. */
function bunSwitch(record: ReleaseRecord, objects: Record<string, Uint8Array>, environmentRoot: string, blobs?: (key: string, expectedHash?: string) => Promise<Uint8Array | null>) {
  const status: DeploymentStatus = {
    launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: record.sha, frontend: null, updatedAt: new Date().toISOString() },
    current: { worker: { sha: null, version: null }, machines: {} }, releases: [record],
  };
  const authority = fakeAuthority(status);
  const host = fakeHost('applied');
  const fetched: string[] = [];
  const errors: unknown[] = [];
  const follower = new ReleaseFollower({
    authority, machineId: 'machine-a', environmentRoot, hostUrl: host.url, controlToken: host.token,
    blobs: { get: blobs ?? (async (key, expectedHash) => { fetched.push(key); const bytes = objects[key] ?? null; if (bytes && expectedHash && hashOf(bytes) !== expectedHash) throw new Error('integrity'); return bytes; }) },
    runningMachineSha: null, generation: 'sha256:' + 'a'.repeat(64), onError: error => { errors.push(error); },
    bunVersion: '0.0.1', assembler: join(import.meta.dir, '../src/machine-update.ts'),
  });
  return { follower, authority, host, fetched, errors };
}

describe('release follower', () => {
  it('applies the account\'s stable release it is given while none is selected, through the verified complete-host updater', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-default-follower-'));
    roots.push(root);
    const sha = `${'a'.repeat(40)}-${process.platform}-${process.arch}`;
    const built = await executable(sha, 'machine', {
      'machine.js': 'machine-default', 'machine-worker.js': 'worker-default',
      'host-runtime.js': 'host-default', 'machine-update.js': 'updater-default',
      'machine-bootstrap.js': 'bootstrap-default', 'drizzle/meta/_journal.json': '{"entries":[]}',
    });
    const artifact = built.artifact;
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: null, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} }, releases: [],
    };
    const baseAuthority = fakeAuthority(status);
    const authority = {
      ...baseAuthority,
      machineProtocol: async (input: { version: number | null; platform?: string | null; features?: readonly string[] }) => {
        if (input.platform !== `${process.platform}-${process.arch}`) throw new Error('The machine did not name its platform');
        // This build checks out each repository of a workspace in its folder.
        if (!input.features?.includes('repositories')) throw new Error('The machine did not report the repositories feature');
        // It reports its command sandbox after its build's features.
        if (reportedCommandSandbox(input.features) !== commandSandboxReport()) throw new Error('The machine did not report its command sandbox');
        status.desired.machine = sha;
        status.releases = [release(sha, artifact, null)];
        return { version: input.version, required: 1 as const, state: 'ready' as const, releaseSha: sha, error: null };
      },
    };
    const host = fakeHost('applied');
    const follower = new ReleaseFollower({
      authority, blobs: { get: async key => built.objects[key] ?? null },
      machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
      runningMachineSha: null, generation: null, onError: error => { throw error; },
    });
    await follower.nudge();
    follower.stop();
    expect(host.launches).toHaveLength(1);
    expect(host.launches[0]).toMatchObject({ entrypoint: 'machine-daemon', target: 'machine', applies: ['machine'], sha, hash: built.manifest.treeHash });
    expect(await readFile(join(host.launches[0]!.path, 'host-runtime.js'), 'utf8')).toBe('host-default');
    expect(await readFile(join(host.launches[0]!.path, 'machine-update.js'), 'utf8')).toBe('updater-default');
    expect(authority.reports).toEqual([]);
  });
  it('downloads the machine bundle and migrations, verifies them, and asks the host to swap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const sha = 'abc123';
    const { artifact, manifest, objects } = await executable(sha, 'machine', {
      'machine.js': 'console.log("machine v2")',
      'host-runtime.js': 'console.log("host v2")',
      'machine-update.js': 'console.log("updater v2")',
      'machine-bootstrap.js': 'console.log("bootstrap v2")',
      'machine.js.map': '{"sources":[]}',
      'drizzle/meta/_journal.json': '{"entries":[]}',
      'drizzle/0000_init.sql': 'CREATE TABLE t (id TEXT);',
      'native/bin/git-lfs': 'bundled-tool',
    });
    const fetched: string[] = [];
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    };
    const authority = fakeAuthority(status);
    const host = fakeHost('applied');
    const follower = new ReleaseFollower({
      authority,
      blobs: {
        get: async (key, expectedHash) => {
          fetched.push(key);
          const bytes = objects[key] ?? null;
          if (bytes && expectedHash && hashOf(bytes) !== expectedHash) throw new Error('integrity');
          return bytes;
        },
      },
      machineId: 'machine-a',
      environmentRoot: root,
      hostUrl: host.url,
      controlToken: host.token,
      runningMachineSha: null,
      generation: 'sha256:' + 'a'.repeat(64),
      onError: (error) => { throw error; },
    });
    await follower.nudge();
    follower.stop();

    expect(fetched).toEqual([artifact.key, ...manifest.files.flatMap((file) => file.chunks.map((chunk) => chunk.key))]);
    expect(host.launches).toHaveLength(1);
    const launch = host.launches[0]!;
    expect(launch.entrypoint).toBe('machine-daemon');
    expect(launch.sha).toBe(sha);
    expect(launch.path).toBe(join(root, 'candidates', `machine-${artifact.hash.slice(7)}`));
    expect(await readFile(join(launch.path, 'machine.js'), 'utf8')).toBe('console.log("machine v2")');
    expect(await readFile(join(launch.path, 'drizzle', '0000_init.sql'), 'utf8')).toBe('CREATE TABLE t (id TEXT);');
    expect(launch.hash).toBe(await hashArtifactPath(launch.path));
    expect(launch.applies).toEqual(['machine']);
    expect(await readFile(join(launch.path, 'native/bin/git-lfs'), 'utf8')).toBe('bundled-tool');
    // The candidate must not report success before the stable host commits its generation.
    expect(authority.reports).toEqual([]);

    // A successor started from the release reports applied and does nothing else while desired matches.
    host.status.machineHash = null;
    const successor = new ReleaseFollower({
      authority,
      blobs: { get: async () => { throw new Error('no downloads expected'); } },
      machineId: 'machine-a',
      environmentRoot: root,
      hostUrl: host.url,
      controlToken: host.token,
      runningMachineSha: sha,
      generation: manifest.treeHash,
      onError: (error) => { throw error; },
    });
    await successor.start();
    expect(authority.reports).toEqual([]);
    host.status.machineHash = manifest.treeHash;
    await successor.nudge();
    expect(authority.reports).toEqual([]);
    process.env.GITSPACE_HOST_HASH = manifest.treeHash;
    await writeFile(join(root, 'host-selection.json'), JSON.stringify({
      version: 1, path: host.launches[0]!.path, hash: manifest.treeHash, releaseSha: sha,
    }));
    await successor.nudge();
    successor.stop();
    expect(authority.reports).toEqual([{ sha, target: 'machine', generation: manifest.treeHash, status: 'applied' }]);
    expect(host.launches).toHaveLength(1);
  });

  it('restores channel targets independently and reports only the committed machine', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-channel-follower-'));
    roots.push(root);
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: null, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [],
    };
    const authority = fakeAuthority(status);
    const host = fakeHost('applied');
    host.status.machineReleaseSha = 'custom-machine';
    host.status.frontendReleaseSha = 'custom-frontend';
    const follower = new ReleaseFollower({
      authority, blobs: { get: async () => { throw new Error('Channel does not download account releases'); } },
      machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
      runningMachineSha: 'custom-machine', generation: null,
      onError: (error) => { throw error; },
    });
    await follower.nudge();
    expect(host.channels).toEqual(['frontend', 'machine']);
    expect(host.status.frontendHash).toBeNull();
    expect(authority.channelReports).toEqual([]);
    await follower.nudge();
    expect(host.channels).toEqual(['frontend', 'machine']);
    expect(authority.channelReports).toEqual([]);
    follower.stop();
    expect(authority.channelReports).toEqual([]);
    const successor = new ReleaseFollower({
      authority, blobs: { get: async () => null }, machineId: 'machine-a', environmentRoot: root,
      hostUrl: host.url, controlToken: host.token, runningMachineSha: null, generation: host.status.machineHash,
      onError: (error) => { throw error; },
    });
    await successor.start();
    expect(authority.channelReports).toEqual([]);
    process.env.GITSPACE_HOST_HASH = host.status.machineHash!;
    await writeFile(join(root, 'host-selection.json'), JSON.stringify({
      version: 1, path: root, hash: host.status.machineHash, releaseSha: null,
    }));
    await successor.nudge();
    successor.stop();
    expect(authority.channelReports).toEqual([
      { target: 'machine', generation: host.status.machineHash! },
    ]);
  });

  it('reassembles a native library crossing the object chunk boundary without truncation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-chunk-follower-'));
    roots.push(root);
    const native = new Uint8Array(EXECUTABLE_CHUNK_BYTES + 7).fill(0x61);
    native.set(new TextEncoder().encode('lastEnd'), EXECUTABLE_CHUNK_BYTES);
    const { artifact, manifest, objects } = await executable('chunked', 'machine', { 'machine.js': 'console.log(1)', 'native.node': native });
    const authority = fakeAuthority({
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: 'chunked', frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release('chunked', artifact, null)],
    });
    const host = fakeHost('applied');
    const follower = new ReleaseFollower({
      authority, blobs: { get: async (key) => objects[key] ?? null }, machineId: 'machine-a', environmentRoot: root,
      hostUrl: host.url, controlToken: host.token, runningMachineSha: null, generation: null,
      onError: (error) => { throw error; },
    });
    await follower.nudge();
    follower.stop();
    expect(manifest.files.find((file) => file.path === 'native.node')!.chunks.map((chunk) => chunk.size)).toEqual([EXECUTABLE_CHUNK_BYTES, 7]);
    const restored = await readFile(join(host.launches[0]!.path, 'native.node'));
    expect(restored.byteLength).toBe(native.byteLength);
    expect(sha256(restored)).toBe(sha256(native));
  });

  it('rejects unauthenticated migration bytes even if blob storage ignores the expected hash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-corrupt-'));
    roots.push(root);
    const sha = 'corrupt';
    const { artifact, manifest, objects } = await executable(sha, 'machine', {
      'machine.js': 'console.log("safe")', 'drizzle/0000_init.sql': 'CREATE TABLE t(id TEXT);',
    });
    const migration = manifest.files.find((file) => file.path.endsWith('.sql'))!;
    objects[migration.chunks[0]!.key] = new TextEncoder().encode('DROP TABLE t;');
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    };
    const authority = fakeAuthority(status);
    const host = fakeHost('applied');
    const errors: unknown[] = [];
    const follower = new ReleaseFollower({
      authority, blobs: { get: async (key) => objects[key] ?? null },
      machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
      runningMachineSha: null, generation: 'old', onError: (error) => { errors.push(error); },
    });
    await follower.nudge();
    follower.stop();
    expect(host.launches).toEqual([]);
    expect(authority.reports[0]).toMatchObject({ target: 'machine', status: 'failed' });
    expect(String(errors[0])).toContain('integrity mismatch');
  });

  it('rejects incompatible authenticated envelopes before downloading runtime files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-incompatible-'));
    roots.push(root);
    const sha = 'incompatible';
    const built = await executable(sha, 'machine', { 'machine.js': 'console.log("machine")' });
    built.manifest.compatibility.bunVersion = '0.0.0';
    const bytes = new TextEncoder().encode(JSON.stringify(built.manifest));
    built.objects[built.artifact.key] = bytes;
    const artifact = { ...built.artifact, hash: sha256(bytes), size: bytes.byteLength };
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    };
    const fetched: string[] = [];
    const authority = fakeAuthority(status);
    const host = fakeHost('applied');
    const follower = new ReleaseFollower({
      authority,
      blobs: { get: async (key) => { fetched.push(key); return built.objects[key] ?? null; } },
      machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
      runningMachineSha: null, generation: null,
    });
    await follower.nudge();
    follower.stop();
    expect(fetched).toEqual([artifact.key]);
    expect(authority.reports[0]).toMatchObject({ target: 'machine', status: 'failed', error: expect.stringContaining('incompatible') });
  });

  it('builds its own generation from the portable release when the built one is for another platform, and launches it', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-portable-'));
    roots.push(root);
    process.env.GITSPACE_NATIVE_CACHE = join(root, 'native-cache');
    const sha = 'portable-only';
    const built = await executable(sha, 'machine', { 'machine.js': 'console.log("built elsewhere")' });
    built.manifest.compatibility.platform = 'darwin';
    const builtBytes = new TextEncoder().encode(JSON.stringify(built.manifest));
    const objects: Record<string, Uint8Array> = { ...built.objects, [built.artifact.key]: builtBytes };
    const machine = { ...built.artifact, hash: sha256(builtBytes), size: builtBytes.byteLength };
    const record = release(sha, machine, null);
    record.artifacts.portable = await portableRelease(root, sha, objects);
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} }, releases: [record],
    };
    const authority = fakeAuthority(status);
    const host = fakeHost('applied');
    const follower = new ReleaseFollower({
      authority, blobs: { get: async (key, expectedHash) => { const bytes = objects[key] ?? null; if (bytes && expectedHash && hashOf(bytes) !== expectedHash) throw new Error('integrity'); return bytes; } },
      machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
      runningMachineSha: null, generation: 'sha256:' + 'a'.repeat(64), onError: error => { throw error; },
    });
    await follower.nudge();
    follower.stop();
    expect(host.launches).toHaveLength(1);
    const launch = host.launches[0]!;
    expect(launch).toMatchObject({ entrypoint: 'machine-daemon', target: 'machine', sha });
    expect(launch.path).toBe(join(root, 'candidates', `machine-portable-${record.artifacts.portable.hash.slice(7)}-${process.platform}-${process.arch}-${Bun.version}`));
    expect(launch.hash).toBe(await hashArtifactPath(launch.path));
    expect((await Bun.$`${process.execPath} ${join(launch.path, 'machine.js')}`.text()).trim()).toBe('main');
    expect(await Bun.file(join(launch.path, 'machine.js.jsc')).exists()).toBe(true);
    expect(authority.reports).toEqual([]);
  });

  it('takes a portable release for another Bun: fetches that Bun from the mirror, verifies it, assembles under it, and launches it on it', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-bun-'));
    roots.push(root);
    process.env.GITSPACE_NATIVE_CACHE = join(root, 'native-cache');
    const environmentRoot = join(root, 'config', 'machine');
    await mkdir(environmentRoot, { recursive: true });
    const calls = join(root, 'bun-calls');
    const bun = bunFixture({ mark: calls });
    const objects: Record<string, Uint8Array> = { [nativeMirrorKey(bun.pin.sha256)]: bun.archive };
    const sha = 'release-on-another-bun';
    const record = release(sha, null, null);
    record.artifacts.portable = await portableRelease(root, sha, objects, bun.pin);
    const { follower, authority, host, fetched, errors } = bunSwitch(record, objects, environmentRoot);
    await follower.nudge();
    follower.stop();
    expect(errors).toEqual([]);
    expect(fetched).toContain(nativeMirrorKey(bun.pin.sha256));
    const runtime = join(root, 'config', 'runtimes', `${sha}-${currentDistributionPlatform()}-${Bun.version}`);
    expect(host.launches).toEqual([{ entrypoint: 'machine-daemon', target: 'machine', applies: ['machine'], path: join(runtime, 'machine'), hash: await hashArtifactPath(join(runtime, 'machine')), sha, bun: join(runtime, 'bin', 'bun') }]);
    // `bin/bun` is the pinned executable, and that Bun ran the assembly: this source's updater in its assemble mode.
    expect(new Uint8Array(await readFile(join(runtime, 'bin', 'bun')))).toEqual(bun.executable);
    const invocations = (await readFile(calls, 'utf8')).trim().split('\n');
    expect(invocations[0]).toBe('--version');
    expect(invocations[1]).toStartWith(`${join(import.meta.dir, '../src/machine-update.ts')} assemble `);
    expect(await Bun.file(join(runtime, 'machine', 'machine.js.jsc')).exists()).toBe(true);
    expect(JSON.parse(await readFile(join(runtime, 'machine', 'machine-native.json'), 'utf8'))).toMatchObject({ bunVersion: Bun.version });
    expect(await readFile(join(runtime, 'host.js'), 'utf8')).toContain(sha256(await readFile(join(runtime, 'machine.manifest.json'))));
    expect(existsSync(join(runtime, '.inputs'))).toBe(false);
    expect(authority.reports).toEqual([]);
  });

  it('refuses a release\'s Bun whose copy in the mirror is not the pinned one, and keeps nothing of it', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-bun-'));
    roots.push(root);
    const environmentRoot = join(root, 'config', 'machine');
    await mkdir(environmentRoot, { recursive: true });
    const bun = bunFixture();
    const tampered = Uint8Array.from(bun.archive);
    tampered[40] ^= 1;
    const objects: Record<string, Uint8Array> = { [nativeMirrorKey(bun.pin.sha256)]: tampered };
    const sha = 'release-on-another-bun';
    const record = release(sha, null, null);
    record.artifacts.portable = await portableRelease(root, sha, objects, bun.pin);
    // A store that does not check digests itself: the follower's own check refuses the copy.
    const { follower, authority, host } = bunSwitch(record, objects, environmentRoot, async key => objects[key] ?? null);
    await follower.nudge();
    follower.stop();
    expect(host.launches).toEqual([]);
    expect(authority.reports).toEqual([{ sha, target: 'machine', generation: 'sha256:' + 'a'.repeat(64), status: 'failed', error: `The account's copy of ${bun.pin.url} does not match its pinned SHA-256 and size` }]);
    expect(await readdir(join(root, 'config', 'runtimes'))).toEqual([]);
  });

  it('refuses a release whose Bun this OS is too old for, with its floor, before fetching that Bun', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-bun-'));
    roots.push(root);
    const environmentRoot = join(root, 'config', 'machine');
    await mkdir(environmentRoot, { recursive: true });
    const bun = bunFixture({ glibc: '99.0' });
    const objects: Record<string, Uint8Array> = { [nativeMirrorKey(bun.pin.sha256)]: bun.archive };
    const sha = 'release-on-another-bun';
    const record = release(sha, null, null);
    record.artifacts.portable = await portableRelease(root, sha, objects, bun.pin);
    const { follower, authority, host, fetched } = bunSwitch(record, objects, environmentRoot);
    await follower.nudge();
    follower.stop();
    expect(host.launches).toEqual([]);
    expect(fetched).not.toContain(nativeMirrorKey(bun.pin.sha256));
    expect(authority.reports).toHaveLength(1);
    expect(authority.reports[0]!.error).toMatch(new RegExp(`^Bun ${Bun.version.replaceAll('.', '\\.')} needs glibc 99\\.0 or newer; this machine has glibc \\d+\\.\\d+\\. Upgrade this computer's Linux to take this release\\.$`));
    expect(existsSync(join(root, 'config', 'runtimes'))).toBe(false);
  });

  it('reports a rolled-back swap as failed once and stops retrying', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const sha = 'def456';
    const { artifact, objects } = await executable(sha, 'machine', { 'machine.js': 'throw new Error("boom")' });
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    };
    const authority = fakeAuthority(status);
    const host = fakeHost('failed');
    const follower = new ReleaseFollower({
      authority,
      blobs: { get: async (key) => objects[key] ?? null },
      machineId: 'machine-a',
      environmentRoot: root,
      hostUrl: host.url,
      controlToken: host.token,
      runningMachineSha: null,
      generation: 'sha256:' + 'a'.repeat(64),
      onError: (error) => { throw error; },
    });
    await follower.nudge();
    await follower.nudge();
    follower.stop();
    expect(host.launches).toHaveLength(1);
    expect(authority.reports).toEqual([{ sha, target: 'machine', generation: 'sha256:' + 'a'.repeat(64), status: 'failed', error: 'health probe failed' }]);
    expect(status.releases[0]!.status.machines['machine-a']).toBe('failed');
  });

  /** A clock whose scheduled actions run only when the test fires them. */
  function manualClock() {
    const scheduled: Array<{ milliseconds: number; action: () => void; cancelled: boolean }> = [];
    return {
      scheduled,
      schedule(milliseconds: number, action: () => void) {
        const entry = { milliseconds, action, cancelled: false };
        scheduled.push(entry);
        return () => { entry.cancelled = true; };
      },
    };
  }
  async function waitingFollower(sha: string, operations: LongOperations, clock: GitWorktreeClock) {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const { artifact, objects } = await executable(sha, 'machine', { 'machine.js': 'machine' });
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    };
    const host = fakeHost('applied');
    const authority = fakeAuthority(status);
    const follower = new ReleaseFollower({
      authority,
      blobs: { get: async (key) => objects[key] ?? null },
      machineId: 'machine-a',
      environmentRoot: root,
      hostUrl: host.url,
      controlToken: host.token,
      runningMachineSha: null,
      generation: 'sha256:' + 'a'.repeat(64),
      onError: (error) => { throw error; },
      longOperations: operations,
      clock,
    });
    return { host, follower, waits: () => authority.protocols.map(({ waiting }) => waiting ?? null) };
  }

  it('waits for a project copy to end before updating the machine, then updates it at once', async () => {
    const sha = 'def458';
    let running = ['copying project crumb-and-co'];
    const copied = Promise.withResolvers<void>();
    const clock = manualClock();
    const { host, follower, waits } = await waitingFollower(sha, { running: () => running, idle: () => copied.promise }, clock);
    await follower.nudge();
    await follower.nudge();
    expect(host.launches).toHaveLength(0);
    // It says that it waits in the pass that begins the wait, and since when in every later one.
    const [before, began, again, ...more] = waits();
    expect(more).toEqual([]);
    expect(before).toBeNull();
    expect(began?.sha).toBe(sha);
    expect(Date.now() - Date.parse(began?.since ?? '')).toBeLessThan(60_000);
    expect(again).toEqual(began);
    running = [];
    copied.resolve();
    // No further nudge: the copy ending starts the update, which no longer needs its hold limit.
    await host.launched;
    expect(waits().slice(3)).toEqual([null]);
    expect(clock.scheduled).toHaveLength(1);
    expect(clock.scheduled[0]).toMatchObject({ milliseconds: UPDATE_HOLD_LIMIT_MS, cancelled: true });
    follower.stop();
    expect(host.launches).toHaveLength(1);
    expect(host.launches[0]).toMatchObject({ target: 'machine', sha });
  });

  it('updates the machine once it has waited the hold limit for work that never ends', async () => {
    const sha = 'def460';
    const clock = manualClock();
    const { host, follower, waits } = await waitingFollower(sha, { running: () => ['working on the checkout of workspace meadowlark'], idle: () => Promise.withResolvers<void>().promise }, clock);
    await follower.nudge();
    await follower.nudge();
    expect(host.launches).toHaveLength(0);
    expect(clock.scheduled).toHaveLength(1);
    expect(clock.scheduled[0]!.milliseconds).toBe(UPDATE_HOLD_LIMIT_MS);
    const waited = waits();
    expect(waited.at(-1)?.sha).toBe(sha);
    clock.scheduled[0]!.action();
    await host.launched;
    follower.stop();
    // The work goes on, and the wait is over all the same.
    expect(waits().slice(waited.length)).toEqual([null]);
    expect(host.launches).toHaveLength(1);
    expect(host.launches[0]).toMatchObject({ target: 'machine', sha });
  });

  it('has versions of workspaces wait for an update it takes, two minutes at most, and not for one that fails, waits for work, or is none', async () => {
    const idle: LongOperations = { running: () => [], idle: async () => {} };
    const taken = manualClock(), first = await waitingFollower('def461', idle, taken);
    expect(first.follower.upToDate()).toBeNull();
    first.follower.updateFirst();
    const waiting = first.follower.upToDate();
    await first.follower.nudge();
    expect(first.host.launches).toHaveLength(1);
    // The update goes on, and so does the wait, until its limit.
    expect(first.follower.upToDate()).toBe(waiting);
    expect(taken.scheduled.map(({ milliseconds }) => milliseconds)).toEqual([120_000]);
    taken.scheduled[0]!.action();
    await waiting;
    expect(first.follower.upToDate()).toBeNull();
    // One that stops for its update never says that others' changes may be installed.
    first.follower.updateFirst();
    first.follower.stop();
    await first.follower.nudge();
    expect(first.follower.upToDate()).not.toBeNull();

    const failing = await waitingFollower('def462', idle, manualClock());
    failing.host.answer = 'failed';
    failing.follower.updateFirst();
    await failing.follower.nudge();
    expect(failing.follower.upToDate()).toBeNull();
    // Its failure is known: nothing is left to take.
    failing.follower.updateFirst();
    await failing.follower.nudge();
    expect([failing.follower.upToDate(), failing.host.launches.length]).toEqual([null, 1]);
    failing.follower.stop();

    const busy = await waitingFollower('def463', { running: () => ['copying project crumb-and-co'], idle: () => Promise.withResolvers<void>().promise }, manualClock());
    busy.follower.updateFirst();
    await busy.follower.nudge();
    expect([busy.follower.upToDate(), busy.host.launches.length]).toEqual([null, 0]);
    busy.follower.stop();
  });

  it('waits for the pass after a connection made while another pass was reading', async () => {
    const { follower } = await waitingFollower('def464', { running: () => ['copying project crumb-and-co'], idle: () => Promise.withResolvers<void>().promise }, manualClock());
    const reading = follower.nudge();
    follower.updateFirst();
    const next = follower.nudge();
    await reading;
    expect(follower.upToDate()).not.toBeNull();
    await next;
    expect(follower.upToDate()).toBeNull();
    follower.stop();
  });

  it('clears an update whose updater ended before it stopped anything and tries the release again, instead of waiting on it forever', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const sha = 'def459';
    const { artifact, objects } = await executable(sha, 'machine', { 'machine.js': 'machine' });
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    };
    const ended = Bun.spawn(['true']);
    await ended.exited;
    const candidate = { version: 1, path: join(root, 'candidates', 'machine-abandoned'), hash: `sha256:${'c'.repeat(64)}`, releaseSha: sha };
    await writeFile(join(root, 'machine-update.json'), JSON.stringify({
      version: 1, pid: ended.pid, hostPid: ended.pid, machinePid: ended.pid, predecessor: { ...candidate, releaseSha: null }, candidate,
      phase: 'prepared', checkpoint: join(root, 'checkpoints', 'complete-abandoned'),
    }));
    const authority = fakeAuthority(status);
    const host = fakeHost('applied');
    const follower = new ReleaseFollower({
      authority,
      blobs: { get: async (key) => objects[key] ?? null },
      machineId: 'machine-a',
      environmentRoot: root,
      hostUrl: host.url,
      controlToken: host.token,
      runningMachineSha: null,
      generation: 'sha256:' + 'a'.repeat(64),
      onError: (error) => { throw error; },
    });
    await follower.nudge();
    follower.stop();
    expect(authority.reports).toEqual([]);
    expect(existsSync(join(root, 'machine-update.json'))).toBe(false);
    expect(JSON.parse(await readFile(join(root, 'machine-update-failure.json'), 'utf8'))).toMatchObject({ sha, unanswered: 1, error: 'The updater ended before it stopped the running machine, which kept running unchanged' });
    expect(host.launches).toHaveLength(1);
  });

  it('tries a failed release again once a launch clears the failure, without reporting the earlier failure again', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const sha = 'def457';
    const { artifact, objects } = await executable(sha, 'machine', { 'machine.js': 'machine' });
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    };
    const authority = fakeAuthority(status);
    const host = fakeHost('failed');
    const generation = 'sha256:' + 'a'.repeat(64);
    const follower = new ReleaseFollower({
      authority, blobs: { get: async (key) => objects[key] ?? null },
      machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
      runningMachineSha: null, generation, onError: (error) => { throw error; },
    });
    await follower.nudge();
    // The updater's record of that failed attempt outlives it.
    await writeFile(join(root, 'machine-update-failure.json'), JSON.stringify({ sha, hash: generation, error: 'did not become ready', at: new Date(Date.now() - 1_000).toISOString() }));
    // The release is launched to machines again.
    delete status.releases[0]!.status.machines['machine-a'];
    status.releases[0]!.machineLaunchedAt = new Date().toISOString();
    host.answer = 'applied';
    await follower.nudge();
    follower.stop();
    expect(host.launches.map(launch => launch.sha)).toEqual([sha, sha]);
    expect(authority.reports).toEqual([{ sha, target: 'machine', generation, status: 'failed', error: 'health probe failed' }]);
  });

  it('tries a release again whose start the account did not answer, and reports it failed the third time in a row', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const sha = 'def458';
    const { artifact, objects } = await executable(sha, 'machine', { 'machine.js': 'machine' });
    const authority = fakeAuthority({
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    });
    /** A machine that went back from the release, as it starts: `unanswered` times in a row now. */
    const restarted = async (unanswered: number) => {
      const host = fakeHost('applied');
      const generation = 'sha256:' + 'a'.repeat(64);
      await writeFile(join(root, 'machine-update-failure.json'), JSON.stringify({ sha, hash: 'sha256:' + 'b'.repeat(64), error: 'GitSpace did not answer', at: new Date().toISOString(), unanswered }));
      const follower = new ReleaseFollower({
        authority, blobs: { get: async (key) => objects[key] ?? null },
        machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
        runningMachineSha: null, generation, onError: (error) => { throw error; },
      });
      await follower.nudge();
      follower.stop();
      return host.launches.length;
    };
    expect(await restarted(1)).toBe(1);
    expect(await restarted(2)).toBe(1);
    expect(authority.reports).toEqual([]);
    expect(await restarted(3)).toBe(0);
    expect(authority.reports).toMatchObject([{ sha, status: 'failed', error: 'GitSpace did not answer' }]);
  });

  it('repeats a pass in which the account did not send the release, without calling that the release\'s failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const sha = 'def461';
    const { artifact, objects } = await executable(sha, 'machine', { 'machine.js': 'machine' });
    const authority = fakeAuthority({
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, artifact, null)],
    });
    const host = fakeHost('applied');
    const clock = manualClock();
    let answers = false;
    const follower = new ReleaseFollower({
      authority, blobs: { get: async (key) => {
        if (!answers) throw new CloudSpaceAuthorityError('DATA_UNAVAILABLE', 'Storage did not answer', { status: 503 });
        return objects[key] ?? null;
      } },
      machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
      runningMachineSha: null, generation: 'sha256:' + 'a'.repeat(64), clock, onError: () => {},
    });
    for (let tries = 1; tries <= 4; tries++) {
      await follower.nudge();
      expect(clock.scheduled).toHaveLength(tries);
    }
    expect(authority.reports).toEqual([]);
    answers = true;
    clock.scheduled.at(-1)?.action();
    await host.launched;
    follower.stop();
    expect(host.launches).toMatchObject([{ target: 'machine', sha }]);
  });

  it('repeats a pass the account did not answer, and none it refused', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const authority = fakeAuthority({
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: null, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} }, releases: [],
    });
    const answers = [new CloudSpaceAuthorityError('CONTROL_UNAVAILABLE', 'The control request failed; try again', { status: 503 }), Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' }), new CloudSpaceAuthorityError('MACHINE_ACCESS_DENIED', 'This computer is not one of the team’s machines.', { status: 403 })];
    const failed: unknown[] = [];
    let passed = Promise.withResolvers<void>();
    authority.deploymentStatus = async () => { throw answers[failed.length]; };
    const clock = manualClock();
    const host = fakeHost('applied');
    const follower = new ReleaseFollower({
      authority, blobs: { get: async () => null }, machineId: 'machine-a', environmentRoot: root, hostUrl: host.url, controlToken: host.token,
      runningMachineSha: null, generation: 'sha256:' + 'a'.repeat(64), clock, onError: (error) => { failed.push(error); passed.resolve(); passed = Promise.withResolvers<void>(); },
    });
    await follower.start();
    for (const passes of [1, 2]) {
      expect(clock.scheduled).toHaveLength(passes);
      const { promise } = passed;
      clock.scheduled[passes - 1]?.action();
      await promise;
    }
    expect(failed).toEqual(answers);
    expect(clock.scheduled.map((repeat) => repeat.milliseconds)).toEqual([2_000, 4_000]);
    follower.stop();
  });

  it('materializes the frontend tree from its manifest and launches it by tree hash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-follower-'));
    roots.push(root);
    const sha = 'fe0001';
    const keys = releaseObjectKeys(sha);
    const files: Record<string, Uint8Array> = {
      'index.html': new TextEncoder().encode('<html>v2</html>'),
      'assets/app.js': new TextEncoder().encode('console.log(2)'),
    };
    const objects: Record<string, Uint8Array> = {};
    const manifest = { files: [] as Array<{ path: string; hash: string; size: number }> };
    for (const [path, bytes] of Object.entries(files)) {
      objects[`${keys.frontend}/${path}`] = bytes;
      manifest.files.push({ path, hash: hashOf(bytes), size: bytes.byteLength });
    }
    objects[keys.frontendManifest] = new TextEncoder().encode(JSON.stringify(manifest));
    // Expected tree hash: build the same tree once to learn it.
    const expectedRoot = mkdtempSync(join(tmpdir(), 'gitspace-frontend-expected-'));
    roots.push(expectedRoot);
    for (const [path, bytes] of Object.entries(files)) await Bun.write(join(expectedRoot, path), bytes);
    const treeHash = await hashArtifactPath(expectedRoot);
    const status: DeploymentStatus = {
      launch: null, canonical: null, defaultRelease: null, desired: { worker: null, machine: null, frontend: sha, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [release(sha, null, { key: keys.frontend, hash: treeHash, size: 0 })],
    };
    const authority = fakeAuthority(status);
    const host = fakeHost('applied');
    const follower = new ReleaseFollower({
      authority,
      blobs: { get: async (key) => objects[key] ?? null },
      machineId: 'machine-a',
      environmentRoot: root,
      hostUrl: host.url,
      controlToken: host.token,
      runningMachineSha: null,
      generation: null,
      onError: (error) => { throw error; },
    });
    await follower.nudge();
    expect(host.launches).toHaveLength(1);
    expect(host.launches[0]).toMatchObject({ entrypoint: 'frontend', sha, hash: treeHash, path: join(root, 'candidates', `frontend-${sha}`) });
    // Once the host serves that tree, nothing is re-launched.
    host.status = { ...host.status, frontendHash: treeHash };
    await follower.nudge();
    follower.stop();
    expect(host.launches).toHaveLength(1);
    expect(authority.reports).toEqual([]);
  });
});
