import { mkdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { ReplacementEnvironment } from './replacement-environment.js';
import { signedCredentialAuthorityGrantSchema } from '@gitspace/protocol/credential-vault';
import { MachineRelayConnector } from './relay-connector.js';
import { sampleMachineTelemetry } from './machine-telemetry.js';
import { hostCommandSandboxReport, reportedMachineFeatures } from './command-sandbox.js';
import { alive, isMachineProcess } from './machine-process.js';
import { acquireMachineLock, atomicJson, readJson, replaceGoneUpdater, UPDATER_GONE_MS, verifyMachine } from './machine-update.js';
import type { MachineSelection } from './machine-update.js';
import { machineSecret, takeMachineSecrets } from './machine-secrets.js';

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

takeMachineSecrets();
const signingPrivateKey = machineSecret('GITSPACE_MACHINE_SIGNING_PRIVATE_KEY');
const environmentRoot = requiredEnvironment('GITSPACE_ENVIRONMENT_ROOT');
const bundleRoot = process.env.GITSPACE_BUNDLE_ROOT ?? import.meta.dir;
await mkdir(environmentRoot, { recursive: true });
const selection: MachineSelection = JSON.parse(requiredEnvironment('GITSPACE_HOST_SELECTION'));
await verifyMachine(selection);
const owner = Number(process.env.GITSPACE_UPDATE_OWNER);
if (owner) {
  const deadline = performance.now() + 30_000;
  for (;;) {
    const transaction = await readJson<{ pid: number; successorPid?: number }>(
      join(environmentRoot, 'machine-update.json'),
    );
    if (transaction?.pid === owner && transaction.successorPid === process.pid) break;
    if (!alive(owner) || performance.now() > deadline) throw new Error('Complete-host launch was not durably authorized');
    await Bun.sleep(50);
  }
} else if (await readJson(join(environmentRoot, 'machine-update.json'))) {
  throw new Error('An interrupted update requires bootstrap recovery before opening the machine database');
}
const releaseLock = acquireMachineLock(environmentRoot, 'host');
// Retired: the artifact cache of envelope-era releases held ciphertext (`sealed`) and its plaintext twin (`plain`).
// Tenant objects now travel as verified plaintext and no machine code reads this directory.
await rm(join(environmentRoot, 'cache'), { recursive: true, force: true });
const controlToken = machineSecret('GITSPACE_CONTROL_TOKEN')
  ?? (await readJson<{ token: string }>(join(environmentRoot, 'host-control.json')))?.token ?? crypto.randomUUID();
await atomicJson(join(environmentRoot, 'host-control.json'), { token: controlToken });
process.env.GITSPACE_HOST_PID = String(process.pid);
process.env.GITSPACE_HOST_HASH = selection.hash;
const previousMachine = await readJson<{ pid: number; hostPid: number; url: string }>(
  join(environmentRoot, 'host-machine.json'),
);
if (previousMachine && await isMachineProcess(environmentRoot, previousMachine.pid)) {
  if (await isMachineProcess(environmentRoot, previousMachine.hostPid)) throw new Error('Another host still owns the running machine');
  const retired = await fetch(`${previousMachine.url}/__control/retire`, {
    method: 'POST',
    headers: { authorization: `Bearer ${controlToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!retired.ok || ((await retired.json()) as { stopMode?: string }).stopMode !== 'replace')
    throw new Error('Orphan machine did not acknowledge retained ownership');
  process.kill(previousMachine.pid, 'SIGTERM');
  // A retired machine that does not drain serves nothing; leaving it alive would keep this machine offline. It is
  // killed after its grace period, and startup continues once it is gone.
  let deadline = performance.now() + 150_000;
  let killed = false;
  while (alive(previousMachine.pid)) {
    if (performance.now() > deadline) {
      if (killed) throw new Error('Orphan machine survived SIGKILL; startup cannot take over its workspaces');
      process.kill(previousMachine.pid, 'SIGKILL');
      killed = true;
      deadline = performance.now() + 10_000;
    }
    await Bun.sleep(100);
  }
}
process.env.GITSPACE_HOST_RPC_PORT = process.env.GITSPACE_RPC_PORT ?? '8081';
process.env.GITSPACE_HOST_RPC_HOST = process.env.GITSPACE_RPC_HOST ?? '127.0.0.1';
process.env.GITSPACE_HOST_WEB_PORT = process.env.GITSPACE_WEB_PORT ?? '0';
const environment = new ReplacementEnvironment({
  id: process.env.GITSPACE_ENVIRONMENT_ID ?? 'machine',
  root: environmentRoot,
  repositoryRoot: environmentRoot,
  rpcPort: Number(process.env.GITSPACE_HOST_RPC_PORT),
  rpcHost: process.env.GITSPACE_HOST_RPC_HOST,
  webPort: Number(process.env.GITSPACE_HOST_WEB_PORT),
  machineId: requiredEnvironment('GITSPACE_MACHINE_ID'),
  controlToken,
  // The host holds the relay connection; the running generation observes terminals.
  liveNotices: (notices) => { for (const notice of notices) relay?.liveNotice(notice); },
});
process.env.GITSPACE_HOST_RPC_PORT = String(environment.options.rpcPort);
process.env.GITSPACE_RPC_PORT = String(environment.options.rpcPort);
process.env.GITSPACE_HOST_WEB_PORT = new URL(environment.hostUrl).port;
process.env.GITSPACE_WEB_PORT = process.env.GITSPACE_HOST_WEB_PORT;
let stopping = false;
const stop = (): void => {
  if (stopping) return;
  stopping = true;
  relay?.stop();
  void environment
    .close()
    .then(async () => {
      const ready = await readJson<{ pid: number }>(join(environmentRoot, 'host-ready.json'));
      if (ready?.pid === process.pid) await rm(join(environmentRoot, 'host-ready.json'), { force: true });
      const pidPath = process.env.GITSPACE_MACHINE_PID_PATH;
      if (pidPath && Number(await readFile(pidPath, 'utf8').catch(() => '')) === process.pid)
        await rm(pidPath, { force: true });
      releaseLock();
      process.exit(0);
    })
    .catch((error) => {
      // A failed drain remains fenced: never exit and leave an untracked child writing the database.
      console.error('[gitspace-host] shutdown failed', error);
    });
};
let relay: MachineRelayConnector | null = null;
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const channelPath = existsSync(join(bundleRoot, 'machine')) ? join(bundleRoot, 'machine') : selection.path;
try {
  await environment.bootMachine(
    channelPath,
    channelPath === selection.path ? undefined : process.env.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH,
    selection,
  );
  await environment.restoreFrontend();
} catch (error) {
  // The updater that started this host goes back. When it is gone, nothing else would.
  if (owner && !stopping) await replaceGoneUpdater(environmentRoot, selection);
  throw error;
}
if (!owner) await atomicJson(join(environmentRoot, 'host-selection.json'), selection);
const relayUrl = process.env.GITSPACE_RELAY_URL;
relay = relayUrl
  ? new MachineRelayConnector({
      relayUrl,
      machineId: requiredEnvironment('GITSPACE_MACHINE_ID'),
      machineGrant: signedCredentialAuthorityGrantSchema.parse(
        JSON.parse(requiredEnvironment('GITSPACE_MACHINE_GRANT')),
      ),
      signingPrivateKey: Uint8Array.from(Buffer.from(signingPrivateKey ?? requiredEnvironment('GITSPACE_MACHINE_SIGNING_PRIVATE_KEY'), 'base64')),
      localOrigin: `http://${environment.options.rpcHost}:${environment.options.rpcPort}`,
      // The running generation fetches what each notice names; one that misses a notice catches up when it starts.
      onNotice: async (notices) => {
        const response = await fetch(`http://${environment.options.rpcHost}:${environment.options.rpcPort}/__control/notice`, {
          method: 'POST',
          headers: { authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ notices }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`Machine notice delivery answered ${response.status}`);
      },
      onUnwatched: (notice) => {
        void fetch(`http://${environment.options.rpcHost}:${environment.options.rpcPort}/__control/live-unwatched`, {
          method: 'POST',
          headers: { authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
          body: JSON.stringify(notice),
          signal: AbortSignal.timeout(10_000),
        }).then((response) => { if (!response.ok) throw new Error(`Live unwatched delivery answered ${response.status}`); })
          .catch((error: unknown) => console.error('[gitspace-relay]', new Date().toISOString(), error));
      },
      features: () => reportedMachineFeatures(hostCommandSandboxReport(environmentRoot), environmentRoot),
      sampleTelemetry: () => sampleMachineTelemetry(environmentRoot),
      onError: (error) => console.error('[gitspace-relay]', new Date().toISOString(), error),
    })
  : null;
relay?.start();
const url = `http://${environment.options.rpcHost === '0.0.0.0' ? '127.0.0.1' : environment.options.rpcHost}:${environment.options.rpcPort}`;
await atomicJson(join(environmentRoot, 'host-ready.json'), { pid: process.pid, hash: selection.hash, url });
if (process.env.GITSPACE_MACHINE_PID_PATH) await atomicJson(process.env.GITSPACE_MACHINE_PID_PATH, process.pid);
console.log(
  `GitSpace host ready pid=${process.pid} rpc=${environment.options.rpcHost}:${environment.options.rpcPort} control=${environment.hostUrl} release=${environment.status().machineReleaseSha ?? 'channel'} sandbox=${hostCommandSandboxReport(environmentRoot)}`,
);
// This host refuses every request until the update that started it is finished. Its updater can be gone by then: a former
// release's gives up after 150 s on a machine that waits for the account, and any can be killed.
if (owner) void (async () => {
  while (existsSync(join(environmentRoot, 'machine-update.json'))) {
    await Bun.sleep(UPDATER_GONE_MS);
    if (!stopping) await replaceGoneUpdater(environmentRoot, selection).catch((error: unknown) => console.error('[gitspace-host] the updater was not replaced', error));
  }
})();
/** The host prunes what releases and earlier versions left on disk once the update that started it, if any, has
 * committed (`machine-update.json` stays until then, and pruning never runs during an update), and once a day after. */
const PRUNE_EVERY_MS = 24 * 60 * 60_000;
let pruning: Promise<void> | null = null;
const prune = () => {
  pruning ??= (async () => {
    while (existsSync(join(environmentRoot, 'machine-update.json'))) await Bun.sleep(5_000);
    const pidPath = process.env.GITSPACE_MACHINE_PID_PATH;
    const removed = await environment.prune({ configRoot: pidPath ? dirname(pidPath) : null, cacheRoot: join(homedir(), '.cache', 'gitspace'), temporaryRoot: tmpdir() });
    console.log(`[gitspace-host] pruned ${removed.length} paths${removed.length ? `: ${removed.join(' ')}` : ''}`);
  })().catch((error: unknown) => console.error('[gitspace-host] pruning failed', error)).finally(() => { pruning = null; });
};
prune();
setInterval(prune, PRUNE_EVERY_MS).unref();
await Promise.withResolvers<never>().promise;
