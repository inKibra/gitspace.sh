import { afterAll, afterEach, beforeAll, expect, it } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Server, Subprocess } from 'bun';
import { ed25519 } from '@noble/curves/ed25519.js';
import { credentialProtocolBase64, signCredentialAuthorityGrant, verifyRelayAuthorization } from '@gitspace/protocol';

const CLI = join(import.meta.dir, '..', 'src', 'index.ts');
const READY_URL = 'http://127.0.0.1:8081';
const roots: string[] = [];
const processes: Subprocess[] = [];
const detachedPids: number[] = [];
let server: Server<undefined>;
/** What the account answers `deploy.status` with (by default an account with no releases), and the release the fake
 * daemon's health names. */
const NO_RELEASES = {
  desired: { worker: null, machine: null, frontend: null, updatedAt: new Date(0).toISOString() }, defaultRelease: null,
  current: { worker: { sha: null, version: null }, machines: {} }, releases: [], launch: null, canonical: null,
};
let deployment: unknown = NO_RELEASES;
let runningRelease: string | null = null;
const machineKey = new Uint8Array(32).fill(3);
const machinePublicKey = credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey));
const machineGrant = signCredentialAuthorityGrant({ version: 1, userId: 'u-test', machineId: 'm-test', signingPublicKey: machinePublicKey, exchangePublicKey: machinePublicKey, capabilities: ['space.control'], generation: 1 }, new Uint8Array(32).fill(9));
const encodedGrant = Buffer.from(JSON.stringify(machineGrant)).toString('base64url');

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/tunnel/')) {
        const verified = verifyRelayAuthorization({ header: request.headers.get('authorization'), signingPublicKey: machinePublicKey, target: `${url.pathname}${url.search}`, maxSkewMs: 30_000 });
        if (verified.status !== 'ok' || request.headers.get('x-gitspace-machine-grant') !== encodedGrant) return new Response(null, { status: 401 });
      }
      if (url.pathname === '/v1/control') return Response.json({ status: 'ok', value: deployment });
      if (url.pathname === '/health') return Response.json({ status: 'ok', machineRelease: runningRelease, commandSandbox: 'partial' });
      return new Response('ok');
    },
  });
});
afterAll(() => server.stop(true));
afterEach(async () => {
  deployment = NO_RELEASES;
  runningRelease = null;
  for (const child of processes.splice(0)) child.kill('SIGKILL');
  for (const pid of detachedPids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
/** A process of the machine configured at `root` as far as its records and environment say; without one, another's. */
function liveProcess(root?: string): Subprocess {
  const child = Bun.spawn(['sleep', '60'], { stdout: 'ignore', stderr: 'ignore', env: { ...process.env, ...(root === undefined ? {} : { GITSPACE_ENVIRONMENT_ROOT: join(root, 'machine') }) } });
  processes.push(child);
  return child;
}
async function deadPid(): Promise<number> {
  const child = Bun.spawn(['true']);
  await child.exited;
  return child.pid;
}
async function configRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'gitspace-cli-host-'));
  roots.push(root);
  await mkdir(join(root, 'machine'), { recursive: true });
  await mkdir(join(root, 'tools'));
  // requireSystemTools only checks that these commands resolve on PATH. The Git LFS check needs `git-lfs` on PATH and
  // `git config --get filter.lfs.process` to print the filter `git lfs install` writes; the fake git answers that, so the
  // host's own git and git-lfs setup do not matter.
  const gitLfsSetUp = 'if [ "$1 $2 $3" = "config --get filter.lfs.process" ]; then echo "git-lfs filter-process"; fi\n';
  for (const tool of ['git', 'git-lfs', 'ssh', 'ssh-agent', 'ssh-add', 'ssh-keygen']) {
    await writeFile(join(root, 'tools', tool), `#!/bin/sh\n${tool === 'git' ? gitLfsSetUp : ''}exit 0\n`);
    await chmod(join(root, 'tools', tool), 0o755);
  }
  const origin = `http://127.0.0.1:${server.port}`;
  await writeFile(join(root, 'config.json'), JSON.stringify({
    version: 4, apiUrl: origin, accountUrl: origin, handle: 'tester', userId: 'u-test', relayUrl: origin, rootPublicKey: 'root',
    machine: { id: 'm-test', label: 'Test machine', signingPrivateKey: Buffer.from(machineKey).toString('base64'), exchangePrivateKey: Buffer.alloc(32, 4).toString('base64'), grant: machineGrant },
  }));
  return root;
}
async function writeHostReady(root: string, pid: number): Promise<void> {
  await writeFile(join(root, 'machine', 'host-ready.json'), JSON.stringify({ pid, hash: 'sha256:test', url: READY_URL }));
}
/** Installs a runtime whose host.js is the given bootstrap script; `bin/bun` is this test's Bun. */
async function installRuntime(root: string, bootstrap: string, extra: Record<string, string> = {}): Promise<void> {
  const runtime = join(root, 'runtime');
  await mkdir(join(runtime, 'bin'), { recursive: true });
  await mkdir(join(runtime, 'machine'));
  await symlink(process.execPath, join(runtime, 'bin', 'bun'));
  await writeFile(join(runtime, 'machine', 'machine-native.json'), '{}');
  await writeFile(join(runtime, 'host.js'), bootstrap);
  for (const [name, source] of Object.entries(extra)) await writeFile(join(runtime, name), source);
  await writeFile(join(root, 'runtime-selection.json'), JSON.stringify({ path: runtime }));
}
async function gitspace(root: string, ...args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GITSPACE_CONFIG_HOME: root, PATH: `${join(root, 'tools')}${delimiter}${process.env.PATH ?? ''}` },
  });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, stdout, stderr };
}

it('takes no other process for the machine\'s, whichever record names its pid', async () => {
  const root = await configRoot();
  const other = liveProcess();
  const lost = await deadPid();
  await writeHostReady(root, other.pid);
  await writeFile(join(root, 'machine.pid'), String(other.pid));
  await writeFile(join(root, 'machine', 'host-waiting.json'), JSON.stringify({ pid: other.pid, at: new Date().toISOString(), why: 'no answer' }));
  await writeFile(join(root, 'machine', 'machine-update.json'), JSON.stringify({ version: 1, pid: other.pid, successorPid: other.pid, hostPid: lost, machinePid: lost, phase: 'rollback' }));
  expect((await gitspace(root, 'machine', 'status')).stdout).toContain('Daemon: stopped');
  expect((await gitspace(root, 'machine', 'stop')).stdout).toContain('Machine is stopped');
  await rm(join(root, 'machine', 'host-ready.json'));
  await writeFile(join(root, 'machine.pid'), String(other.pid));
  expect((await gitspace(root, 'machine', 'stop')).stdout).toContain('Machine is stopped');
  expect(alive(other.pid)).toBe(true);
});

it('says why the machine does not start, and what to do', async () => {
  const root = await configRoot();
  await installRuntime(root, `throw new Error('no space left on device');`);
  const failed = await gitspace(root, 'machine', 'start');
  expect(failed.exitCode).toBe(1);
  expect(failed.stderr).toContain(`Machine failed to start: no space left on device. Run gitspace machine start again; if that fails too, gitspace doctor checks this computer, and ${join(root, 'machine.log')} has the details.`);
});

it('gives the commands that replace a machine whose files are damaged, and they do', async () => {
  const root = await configRoot();
  // The installed runtime's own machine starts once the damaged release is out of the way.
  await installRuntime(root, `
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const machine = process.env.GITSPACE_ENVIRONMENT_ROOT;
if (existsSync(join(machine, 'host-selection.json'))) throw new Error('Complete machine artifact integrity mismatch');
const ready = join(machine, 'host-ready.json');
writeFileSync(ready + '.tmp', JSON.stringify({ pid: process.pid, hash: 'sha256:test', url: '${READY_URL}' }));
renameSync(ready + '.tmp', ready);
// Keeps the fake host alive until the test kills it.
setInterval(() => {}, 60_000);
`);
  const damaged = join(root, 'machine', 'candidates', 'machine-new');
  await mkdir(damaged, { recursive: true });
  await writeFile(join(damaged, 'machine-native.json'), '{}');
  await writeFile(join(root, 'machine', 'host-selection.json'), JSON.stringify({ version: 1, path: damaged, hash: `sha256:${'0'.repeat(64)}`, releaseSha: 'new' }));
  const failed = await gitspace(root, 'machine', 'start');
  expect(failed.stderr).toContain(`Machine failed to start: the files of its release at ${damaged} are damaged.`);
  const remove = failed.stderr.split('\n').find((line) => line.startsWith('  rm -rf '));
  if (!remove) throw new Error(`No command in: ${failed.stderr}`);
  expect(await Bun.spawn(['sh', '-c', remove]).exited).toBe(0);
  expect(existsSync(damaged)).toBe(false);
  expect(existsSync(join(root, 'runtime-selection.json'))).toBe(true);
  const started = await gitspace(root, 'machine', 'start');
  const ready: unknown = JSON.parse(await readFile(join(root, 'machine', 'host-ready.json'), 'utf8'));
  if (typeof ready !== 'object' || ready === null || !('pid' in ready) || typeof ready.pid !== 'number') throw new Error('The runtime did not record readiness');
  detachedPids.push(ready.pid);
  expect(started.stdout).toContain(`Machine runtime ready (pid ${ready.pid})`);
});

it('authenticates machine status health through the private tunnel', async () => {
  const result = await gitspace(await configRoot(), 'machine', 'status');
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('Machine tunnel: reachable');
});

it('shows the release the daemon runs, its command sandbox, the release the account wants it on, and why this machine failed that one', async () => {
  const root = await configRoot();
  const host = liveProcess(root);
  await writeFile(join(root, 'machine', 'host-ready.json'), JSON.stringify({ pid: host.pid, hash: 'sha256:test', url: `http://127.0.0.1:${server.port}` }));
  const running = '9'.repeat(40);
  const wanted = 'e'.repeat(40);
  const record = (sha: string, label: string, machines: Record<string, 'applied' | 'failed'>) => ({
    sha, label, source: { kind: 'release', tag: label, pin: `${sha}:${'0'.repeat(64)}` }, builtBy: 'account', createdAt: new Date().toISOString(),
    artifacts: { worker: null, machine: null, frontend: null }, worker: null, status: { worker: 'applied', frontend: 'applied', machines }, error: null,
    ...(machines['m-test'] === 'failed' ? { machineErrors: { 'm-test': 'Complete successor host failed readiness' } } : {}),
  });
  runningRelease = running;
  deployment = {
    desired: { worker: wanted, machine: wanted, frontend: wanted, updatedAt: new Date().toISOString() }, defaultRelease: wanted,
    current: { worker: { sha: wanted, version: wanted }, machines: { 'm-test': { sha: running, generation: null } } },
    releases: [record(wanted, 'v0.2.0-rc.79', { 'm-test': 'failed' }), record(running, 'v0.2.0-rc.78', { 'm-test': 'applied' })],
    launch: null, canonical: null,
  };
  const result = await gitspace(root, 'machine', 'status');
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain(`Running release: v0.2.0-rc.78 (${running.slice(0, 12)})`);
  expect(result.stdout).toContain('Command sandbox: Partial. Commands can’t reach other projects’ files');
  expect(result.stdout).toContain(`Desired release: v0.2.0-rc.79 (${wanted.slice(0, 12)})`);
  expect(result.stdout).toContain('Release update failed: Complete successor host failed readiness');
});

it('reports the host from host-ready.json as running while machine.pid is stale', async () => {
  const root = await configRoot();
  const host = liveProcess(root);
  await writeHostReady(root, host.pid);
  await writeFile(join(root, 'machine.pid'), String(await deadPid()));
  const result = await gitspace(root, 'machine', 'status');
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain(`Daemon: running (pid ${host.pid}, rpc ${READY_URL})`);
});

it('reports stopped when the host-ready pid is dead even if machine.pid names a live process', async () => {
  const root = await configRoot();
  await writeHostReady(root, await deadPid());
  await writeFile(join(root, 'machine.pid'), String(liveProcess(root).pid));
  const result = await gitspace(root, 'machine', 'status');
  expect(result.stdout).toContain('Daemon: stopped');
});

it('refuses to start a second host while the host-ready host is alive', async () => {
  const root = await configRoot();
  const host = liveProcess(root);
  await writeHostReady(root, host.pid);
  await writeFile(join(root, 'machine.pid'), String(await deadPid()));
  const result = await gitspace(root, 'machine', 'start');
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(`Machine is already running (pid ${host.pid})`);
});

it('treats a detached successor that wrote host-ready.json as started after the spawned bootstrap exited', async () => {
  const root = await configRoot();
  // Mirrors bootstrap recovery: the updater launches a detached successor, waits for its readiness record,
  // leaves machine.pid naming itself, and exits.
  await installRuntime(root, `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const successor = spawn(process.execPath, [join(import.meta.dir, 'successor.js')], { detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: process.env });
await once(successor.stdout, 'data');
successor.unref();
writeFileSync(process.env.GITSPACE_MACHINE_PID_PATH, String(process.pid));
process.exit(0);
`, {
    'successor.js': `
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const ready = join(process.env.GITSPACE_ENVIRONMENT_ROOT, 'host-ready.json');
writeFileSync(ready + '.tmp', JSON.stringify({ pid: process.pid, hash: 'sha256:test', url: '${READY_URL}' }));
renameSync(ready + '.tmp', ready);
console.log('ready');
// Keeps the fake host alive until the test kills it.
setInterval(() => {}, 60_000);
`,
  });
  const result = await gitspace(root, 'machine', 'start');
  const ready: unknown = JSON.parse(await readFile(join(root, 'machine', 'host-ready.json'), 'utf8'));
  if (typeof ready !== 'object' || ready === null || !('pid' in ready) || typeof ready.pid !== 'number') throw new Error('Successor did not record readiness');
  detachedPids.push(ready.pid);
  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain(`Machine runtime ready (pid ${ready.pid})`);
  expect(alive(ready.pid)).toBe(true);
  expect(alive(Number(await readFile(join(root, 'machine.pid'), 'utf8')))).toBe(false);
});

it('starts a legacy host that only records machine.pid and announces readiness in the log', async () => {
  const root = await configRoot();
  await installRuntime(root, `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.GITSPACE_MACHINE_PID_PATH, String(process.pid));
console.log('GitSpace host ready pid=' + process.pid + ' rpc=127.0.0.1:8081');
// Keeps the fake host alive until the test kills it.
setInterval(() => {}, 60_000);
`);
  const result = await gitspace(root, 'machine', 'start');
  const pid = Number(await readFile(join(root, 'machine.pid'), 'utf8'));
  detachedPids.push(pid);
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain(`Machine runtime ready (pid ${pid})`);
  expect(existsSync(join(root, 'machine', 'host-ready.json'))).toBe(false);
});

it('stops the host named by host-ready.json, not the process in a stale machine.pid', async () => {
  const root = await configRoot();
  const host = liveProcess(root);
  const unrelated = liveProcess();
  await writeHostReady(root, host.pid);
  await writeFile(join(root, 'machine.pid'), String(unrelated.pid));
  const result = await gitspace(root, 'machine', 'stop');
  expect(result.stdout).toContain('Machine stopped');
  expect(await host.exited).not.toBe(0);
  expect(alive(unrelated.pid)).toBe(true);
  expect(existsSync(join(root, 'machine.pid'))).toBe(false);
});

it('reports and stops a legacy machine.pid-only host', async () => {
  const root = await configRoot();
  const host = liveProcess(root);
  await writeFile(join(root, 'machine.pid'), String(host.pid));
  expect((await gitspace(root, 'machine', 'status')).stdout).toContain(`Daemon: running (pid ${host.pid})`);
  const result = await gitspace(root, 'machine', 'stop');
  expect(result.stdout).toContain('Machine stopped');
  expect(await host.exited).not.toBe(0);
  expect((await gitspace(root, 'machine', 'status')).stdout).toContain('Daemon: stopped');
});

it('says that a machine waits for GitSpace, starts no second one, and stops it', async () => {
  const root = await configRoot();
  const host = liveProcess(root);
  await installRuntime(root, `throw new Error('a second machine was started')`);
  await writeFile(join(root, 'machine', 'host-waiting.json'), JSON.stringify({ pid: host.pid, at: new Date().toISOString(), why: 'GitSpace is finishing an update' }));
  expect((await gitspace(root, 'machine', 'status')).stdout).toContain(`Daemon: starting (pid ${host.pid}): GitSpace does not answer yet (GitSpace is finishing an update); it asks again until it does`);
  expect((await gitspace(root, 'machine', 'start')).stderr).toContain(`Machine is already starting (pid ${host.pid})`);
  expect((await gitspace(root, 'machine', 'stop')).stdout).toContain('Machine stopped');
  expect(await host.exited).not.toBe(0);
  expect((await gitspace(root, 'machine', 'status')).stdout).toContain('Daemon: stopped');
});

it('stops an updater that is bringing the machine back, and the host it was starting', async () => {
  const root = await configRoot();
  const updater = liveProcess(root);
  const host = liveProcess(root);
  await writeFile(join(root, 'machine', 'machine-update.json'), JSON.stringify({ version: 1, pid: updater.pid, successorPid: host.pid, phase: 'rollback' }));
  expect((await gitspace(root, 'machine', 'status')).stdout).toContain('Daemon: starting (an update is under way)');
  expect((await gitspace(root, 'machine', 'stop')).stdout).toContain('Machine stopped');
  expect(await updater.exited).not.toBe(0);
  expect(await host.exited).not.toBe(0);
  // The next start takes the update up again.
  expect(existsSync(join(root, 'machine', 'machine-update.json'))).toBe(true);
});
