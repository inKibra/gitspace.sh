#!/usr/bin/env bun
import { checkCommandSandbox, describeSandboxCheck, socketRoomRefusal } from '@gitspace/supervisor';
import { DEFAULT_SERVICE_DOMAIN, serviceDomainOfRelayUrl } from '@gitspace/protocol-environment/domains';
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { closeSync, existsSync, openSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { MACHINE_PAIRING_TTL_MS, createRelayAuthorization, createServerClock, decodeMachinePairingToken, releaseTargetSchema, sendSigned, signRpcRequest, type MachineDeploymentStatus } from '@gitspace/protocol';
import { commandSandboxDetail, commandSandboxLabel, commandSandboxWarns, parseCommandSandbox, type CommandSandboxReport } from '@gitspace/protocol/deployment';
import { credentialProtocolBase64, type SignedCredentialAuthorityGrant } from '@gitspace/protocol/credential-vault';
import { Command } from 'commander';
import openBrowser from 'open';
import { BrowserRelaySupervisor, CloudDataCheckpointBlobStore, CloudSpaceCheckpointAuthority, isMachineProcess, listMachineMcpEnv, machineMcpEnvRoot, setMachineMcpEnv, settleInterruptedUpdate, tryContainerEngine, unsetMachineMcpEnv, verifyMachine } from '@gitspace/account-machine';
import { SERVICE_TOKEN_MAX_TTL_S, SERVICE_TOKEN_MIN_TTL_S, ServiceTokenRequestSchema } from '@gitspace/protocol-environment';
import { allowDocker } from './allow-docker.js';
import { allowFullSandbox } from './allow-full-sandbox.js';
import { installRuntime } from './bootstrap.js';
import { grantOperatorCredits } from './operator-credits.js';

const CONFIG_ROOT = process.env.GITSPACE_CONFIG_HOME ?? join(homedir(), '.config', 'gitspace');
const CONFIG_PATH = join(CONFIG_ROOT, 'config.json');
const HOST_READY_PATH = join(CONFIG_ROOT, 'machine', 'host-ready.json');
/** Where the machine keeps the launcher of its command sandbox. */
const LAUNCHERS = join(CONFIG_ROOT, 'machine', 'sandbox');
const HOST_WAITING_PATH = join(CONFIG_ROOT, 'machine', 'host-waiting.json');
const UPDATE_TRANSACTION_PATH = join(CONFIG_ROOT, 'machine', 'machine-update.json');
/** Legacy mirror of the host pid; authoritative only on installs whose hosts predate host-ready.json. */
const PID_PATH = join(CONFIG_ROOT, 'machine.pid');
const LOG_PATH = join(CONFIG_ROOT, 'machine.log');
const PAIRING_PATH = join(CONFIG_ROOT, 'pairing.json');
interface MachineConfig {
  version: 4;
  apiUrl: string;
  accountUrl: string;
  handle: string;
  userId: string;
  relayUrl: string;
  rootPublicKey: string;
  machine: { id: string; label: string; signingPrivateKey: string; exchangePrivateKey: string; grant: SignedCredentialAuthorityGrant };
}
interface PendingPairing {
  pairingId: string;
  machineId: string;
  label: string;
  signingPrivateKey: string;
  exchangePrivateKey: string;
}
interface EnrolledPairing {
  state: 'enrolled';
  userId: string;
  handle: string;
  accountUrl: string;
  relayUrl: string;
  apiUrl: string;
  rootPublicKey: string;
  machineId: string;
  grant: SignedCredentialAuthorityGrant;
}

async function loadConfig(options: { readOnly?: boolean } = {}): Promise<MachineConfig | null> {
  try {
    const config = JSON.parse(await readFile(CONFIG_PATH, 'utf8')) as Omit<MachineConfig, 'version'> & { version: number };
    if (config.version !== 3 && config.version !== 4) throw new Error('This is a legacy enrollment. Revoke the old machine in your team before relinking it. Your local files have not been changed.');
    if (config.version === 3) {
      const migrated: MachineConfig = { version: 4, apiUrl: config.apiUrl, accountUrl: config.accountUrl, handle: config.handle, userId: config.userId, relayUrl: config.relayUrl, rootPublicKey: config.rootPublicKey, machine: config.machine };
      if (!options.readOnly) await savePrivateJson(CONFIG_PATH, migrated);
      return migrated;
    }
    return config as MachineConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
async function requireConfig(): Promise<MachineConfig> {
  const config = await loadConfig();
  if (!config) throw new Error('This machine is not linked. Open your team in GitSpace, choose Settings > Machines > Add a computer, and follow the pairing steps.');
  return config;
}
async function savePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(CONFIG_ROOT, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}
/** The account's clock for every request this process signs. */
const accountClock = createServerClock();
const ENVIRONMENT_ROOT = join(CONFIG_ROOT, 'machine');
/** `url` and `waiting`: null for a host that serves (its URL is known since `host-ready.json`), else why its machine
 * still waits for the account. */
interface RunningHost { pid: number; url: string | null; waiting: string | null }
/**
 * Every modern host, including detached updater/recovery successors, records itself in host-ready.json once it
 * serves. machine.pid can be left pointing at an exited bootstrap, so it is consulted only when no record exists.
 */
async function runningHost(): Promise<RunningHost | null> {
  const readyRecord = await readFile(HOST_READY_PATH, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  if (readyRecord === null) {
    const waiting = await waitingHost();
    if (waiting) return waiting;
    const legacyRecord = await readFile(PID_PATH, 'utf8').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    });
    const pid = Number(legacyRecord?.trim());
    return await isMachineProcess(ENVIRONMENT_ROOT, pid) ? { pid, url: null, waiting: null } : null;
  }
  const ready: unknown = JSON.parse(readyRecord);
  if (typeof ready !== 'object' || ready === null || !('pid' in ready) || !('url' in ready) || typeof ready.url !== 'string' || typeof ready.pid !== 'number' || !Number.isSafeInteger(ready.pid) || ready.pid <= 0) {
    throw new Error(`Invalid host readiness record ${HOST_READY_PATH}; no process was signalled.`);
  }
  return await isMachineProcess(ENVIRONMENT_ROOT, ready.pid) ? { pid: ready.pid, url: ready.url, waiting: null } : waitingHost();
}
/** The host whose machine waits for the account to answer before it serves (`host-waiting.json`). */
async function waitingHost(): Promise<RunningHost | null> {
  const record: unknown = await Bun.file(HOST_WAITING_PATH).json().catch(() => null);
  if (typeof record !== 'object' || record === null || !('pid' in record) || typeof record.pid !== 'number' || !('why' in record) || typeof record.why !== 'string') return null;
  return await isMachineProcess(ENVIRONMENT_ROOT, record.pid) ? { pid: record.pid, url: null, waiting: record.why } : null;
}
/** The live process of an update: its updater, which launches the successor host even after the bootstrap that found it
 * has exited, else the host it was starting when it ended. */
async function updateProcess(): Promise<number | null> {
  const record = await readFile(UPDATE_TRANSACTION_PATH, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  if (record === null) return null;
  const transaction: unknown = JSON.parse(record);
  if (typeof transaction !== 'object' || transaction === null) return null;
  for (const pid of ['pid' in transaction ? transaction.pid : null, 'successorPid' in transaction ? transaction.successorPid : null]) {
    if (typeof pid === 'number' && await isMachineProcess(ENVIRONMENT_ROOT, pid)) return pid;
  }
  return null;
}
async function selectedMachineRoot(runtimeRoot: string): Promise<string> {
  let source: string;
  try { source = await readFile(join(CONFIG_ROOT, 'machine', 'host-selection.json'), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return join(runtimeRoot, 'machine');
    throw error;
  }
  const selected = JSON.parse(source) as { version?: number; path?: string };
  if (selected.version !== 1 || typeof selected.path !== 'string' || selected.path.length === 0) throw new Error('Invalid complete machine selection; your workspace data has not been changed.');
  return selected.path;
}
/** What to do when the files of the machine at `path` are damaged: the next start goes back to the installed runtime, or
 * builds it anew when it is the damaged one, and the computer then follows its team's release again. */
function damagedFiles(path: string): string {
  const remove = [
    // A machine built with its runtime is replaced with it, and any other alone.
    ...(existsSync(join(dirname(path), 'host.js')) ? [dirname(path), join(CONFIG_ROOT, 'runtime-selection.json')] : [path, `${path}.manifest.json`]),
    join(ENVIRONMENT_ROOT, 'host-selection.json'), UPDATE_TRANSACTION_PATH,
  ];
  return `the files of its release at ${path} are damaged. These three commands install it again; your workspaces and checkouts stay:\n  gitspace machine stop\n  rm -rf ${remove.map((file) => `'${file}'`).join(' ')}\n  gitspace machine start`;
}
/** Why the machine did not start, and what to do. `why`: what its processes said. */
async function startProblem(why: string | undefined): Promise<string> {
  const selection: unknown = await Bun.file(join(ENVIRONMENT_ROOT, 'host-selection.json')).json().catch(() => null);
  if (typeof selection === 'object' && selection !== null && 'path' in selection && typeof selection.path === 'string' && 'hash' in selection && typeof selection.hash === 'string') {
    const intact = await verifyMachine({ version: 1, path: selection.path, hash: selection.hash, releaseSha: null }).then(() => true, () => false);
    if (!intact) return damagedFiles(selection.path);
  }
  return `${why ?? 'it gave no reason'}. Run gitspace machine start again; if that fails too, gitspace doctor checks this computer, and ${LOG_PATH} has the details.`;
}
const GIT_LFS_SETUP = 'Install Git LFS (https://git-lfs.com: `sudo apt install git-lfs`, `brew install git-lfs`, or the release binary) and run `git lfs install` once.';
/** Whether Git LFS is set up the standard way for this user: the binary on PATH and its filter configured. GitSpace
 * runs its own copy, but `git lfs install` makes the filter required, so git outside GitSpace needs the binary too. */
function gitLfsStatus(): string | null {
  if (!Bun.which('git-lfs')) return `Git LFS is not installed. ${GIT_LFS_SETUP}`;
  const filter = Bun.spawnSync(['git', 'config', '--get', 'filter.lfs.process'], { stdout: 'pipe', stderr: 'ignore' });
  if (filter.exitCode !== 0 || !filter.stdout.toString().trim()) return `Git LFS is installed but not set up (\`git lfs install\` has not been run). ${GIT_LFS_SETUP}`;
  return null;
}
function requireSystemTools(): void {
  const missing = ['git', 'ssh', 'ssh-agent', 'ssh-add', 'ssh-keygen'].filter(tool => !Bun.which(tool));
  if (missing.length) throw new Error(`Install Git and the OpenSSH client before linking this machine. Missing: ${missing.join(', ')}. Bun is included by GitSpace.`);
  const lfs = gitLfsStatus();
  if (lfs) throw new Error(lfs);
  const sockets = socketRoomRefusal(ENVIRONMENT_ROOT);
  if (sockets) throw new Error(sockets);
}
async function startMachine(): Promise<void> {
  const config = await requireConfig();
  requireSystemTools();
  const current = await runningHost();
  if (current) throw new Error(current.waiting ? `Machine is already starting (pid ${current.pid}); GitSpace does not answer yet (${current.waiting}), and it asks again until it does` : `Machine is already running (pid ${current.pid})`);
  const selectionPath = join(CONFIG_ROOT, 'runtime-selection.json');
  if (!existsSync(selectionPath)) {
    console.log(`Building the machine runtime from ${config.handle}'s release...`);
    const blobs = new CloudDataCheckpointBlobStore({ baseUrl: config.apiUrl, userId: config.userId, machineId: config.machine.id, signingPrivateKey: credentialProtocolBase64.decode(config.machine.signingPrivateKey), clock: accountClock });
    await installRuntime(CONFIG_ROOT, { accountUrl: config.accountUrl, blobs });
  }
  const { path: runtimeRoot } = JSON.parse(await readFile(selectionPath, 'utf8')) as { path: string };
  const bun = join(runtimeRoot, 'bin', 'bun');
  await mkdir(ENVIRONMENT_ROOT, { recursive: true, mode: 0o700 });
  // Before the runtime's own bootstrap reads the update: that one can be as old as this computer's installation.
  await settleInterruptedUpdate(ENVIRONMENT_ROOT);
  if (!existsSync(bun)) throw new Error(`Machine failed to start: ${damagedFiles(join(runtimeRoot, 'machine'))}`);
  const selected = await selectedMachineRoot(runtimeRoot);
  if (!existsSync(join(selected, 'machine-native.json'))) throw new Error(`Machine failed to start: ${damagedFiles(selected)}`);
  await rm(PID_PATH, { force: true });
  const log = openSync(LOG_PATH, 'a', 0o600);
  let offset = statSync(LOG_PATH).size;
  const child = Bun.spawn([bun, join(runtimeRoot, 'host.js')], {
    cwd: CONFIG_ROOT, detached: true, stdout: log, stderr: log,
    env: {
      ...process.env,
      PATH: `${join(runtimeRoot, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      GITSPACE_ENVIRONMENT_ROOT: ENVIRONMENT_ROOT,
      GITSPACE_BUNDLE_ROOT: runtimeRoot,
      GITSPACE_MACHINE_PID_PATH: PID_PATH,
      GITSPACE_MACHINE_ID: config.machine.id,
      GITSPACE_MACHINE_LABEL: config.machine.label,
      GITSPACE_MACHINE_SIGNING_PRIVATE_KEY: config.machine.signingPrivateKey,
      GITSPACE_MACHINE_GRANT: JSON.stringify(config.machine.grant),
      GITSPACE_ROOT_PUBLIC_KEY: config.rootPublicKey,
      GITSPACE_CONTROL_URL: config.apiUrl,
      GITSPACE_USER_ID: config.userId,
      GITSPACE_RELAY_URL: config.relayUrl,
      GITSPACE_PUBLIC_RPC_URL: `${config.relayUrl}/tunnel/${encodeURIComponent(config.machine.id)}/rpc`,
      // The install's service domain, which the account's relay URL names (`<handle>.<service domain>`).
      GITSPACE_SERVICE_DOMAIN: serviceDomainOfRelayUrl(config.relayUrl, config.handle) ?? DEFAULT_SERVICE_DOMAIN,
      GITSPACE_SERVICE_NAMESPACE: config.handle,
      // Retired broker credentials must not leak into tool-machine processes.
      OMP_AUTH_BROKER_URL: undefined,
      OMP_AUTH_BROKER_TOKEN: undefined,
      GITSPACE_MANAGED_SPACE_ROOT: process.env.GITSPACE_MANAGED_SPACE_ROOT ?? join(homedir(), 'gitspace', 'spaces'),
    },
  });
  closeSync(log);
  child.unref();
  console.log(`Starting ${config.machine.label}. Its releases are managed by your team.`);
  const reader = await open(LOG_PATH, 'r');
  const bytes = Buffer.alloc(16 * 1024);
  let recent = '';
  try {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      // Sample the bootstrap first: a recovery successor becomes ready before the bootstrap that launched it exits.
      const starting = (child.exitCode === null && child.signalCode === null) || await updateProcess() !== null;
      const host = await runningHost();
      const { bytesRead } = await reader.read(bytes, 0, bytes.length, offset);
      offset += bytesRead;
      recent = (recent + bytes.toString('utf8', 0, bytesRead)).slice(-32_768);
      // host-ready.json is written only once the host serves; legacy pid-file hosts announce readiness in the log.
      if (host && (host.url !== null || recent.includes(`GitSpace host ready pid=${host.pid} `))) {
        console.log(`Machine runtime ready (pid ${host.pid}). Check its connection in ${config.accountUrl}`);
        return;
      }
      if (!host && !starting) throw new Error(`Machine failed to start: ${await startProblem(/^error: (.+)$/mu.exec(recent)?.[1])}`);
      await Bun.sleep(500);
    }
    const waiting = (await runningHost())?.waiting;
    if (waiting) {
      console.log(`The machine is starting, and GitSpace does not answer yet (${waiting}). It asks again until it does; gitspace machine status shows when it runs.`);
      return;
    }
    // The way back is repeated until it works; its last failure says what stands in its way.
    const again = /"stage":"rollback-again","error":"(?:Error: )?((?:[^"\\]|\\.)*)"/gu;
    const last = [...recent.matchAll(again)].at(-1)?.[1];
    throw new Error(last === undefined
      ? `The machine is still starting. gitspace machine status shows when it runs. If it does not, run gitspace machine stop, then gitspace machine start; the log is ${LOG_PATH}. No process was killed.`
      : `The machine has not started yet and tries again by itself: ${await startProblem(last)}`);
  } finally { await reader.close(); }
}
async function stopMachine(): Promise<void> {
  const deadline = Date.now() + 120_000;
  const signalled = new Set<number>();
  // Re-resolve after each wait: an updater may hand ownership to a successor host while this one drains. While none
  // serves, the updater ends first, or it would start the next one; the next start takes its update up again.
  for (;;) {
    const host = await runningHost();
    const pid = host?.url ? host.pid : await updateProcess() ?? host?.pid ?? null;
    if (pid === null) break;
    if (Date.now() >= deadline) throw new Error(`Machine ${pid} has not stopped. Inspect ${LOG_PATH}; it has not been force-killed.`);
    if (!signalled.has(pid)) {
      // Asked just before: the process seen a moment ago can have ended, and its pid be another's.
      if (await isMachineProcess(ENVIRONMENT_ROOT, pid)) process.kill(pid, 'SIGTERM');
      signalled.add(pid);
    }
    await Bun.sleep(250);
  }
  await rm(PID_PATH, { force: true });
  console.log(signalled.size === 0 ? 'Machine is stopped' : 'Machine stopped');
}

const program = new Command().name('gitspace').description('Connect this computer to your GitSpace team').version('1.0.0');
const machine = program.command('machine').description('Link and operate this computer');
machine.command('setup').description('Link using the pairing command from your team, then start the runtime')
  .requiredOption('--pair <token>', 'Short-lived pairing token from Settings > Machines > Add a computer')
  .option('--label <label>', 'Machine label', hostname())
  .action(async (options: { pair: string; label: string }) => {
    requireSystemTools();
    if (await loadConfig()) throw new Error('This computer is already linked. Use gitspace machine start, or remove its enrollment before linking another team.');
    const token = decodeMachinePairingToken(options.pair);
    if (!token) throw new Error('This is not a complete pairing token: copy the whole command from Settings > Machines > Add a computer again.');
    let pending: PendingPairing;
    try {
      pending = JSON.parse(await readFile(PAIRING_PATH, 'utf8')) as PendingPairing;
      if (pending.pairingId !== token.pairingId) throw new Error('Another pairing is recorded locally. Cancel it in the browser and remove the local pairing.json before starting a new one.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      pending = { pairingId: token.pairingId, machineId: `m-${crypto.randomUUID()}`, label: options.label.slice(0, 160), signingPrivateKey: credentialProtocolBase64.encode(ed25519.utils.randomSecretKey()), exchangePrivateKey: credentialProtocolBase64.encode(x25519.utils.randomSecretKey()) };
      await savePrivateJson(PAIRING_PATH, pending);
    }
    const privateKey = credentialProtocolBase64.decode(pending.signingPrivateKey);
    const pairingRequest = async <T>(action: 'claim' | 'poll', payload: object): Promise<T> => {
      const url = new URL(`/v1/machine-pairings/${action}`, token.apiUrl);
      const body = new TextEncoder().encode(JSON.stringify(payload));
      const response = await sendSigned(accountClock, timestamp => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitspace-device': signRpcRequest({ deviceId: token.pairingId, signingPrivateKey: privateKey, method: 'POST', path: url.pathname, body, timestamp }) }, body, signal: AbortSignal.timeout(30_000) }));
      const result = await response.json() as { status: string; value: T; error?: { message?: string } };
      if (!response.ok || result.status !== 'ok') throw new Error(result.error?.message ?? `Machine pairing failed (HTTP ${response.status})`);
      return result.value;
    };
    await pairingRequest('claim', { userId: token.userId, pairingId: token.pairingId, token: token.token, machineId: pending.machineId, label: pending.label, signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(privateKey)), exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(credentialProtocolBase64.decode(pending.exchangePrivateKey))) });
    console.log(`Approve ${pending.label} in the browser. Signing key: ${credentialProtocolBase64.encode(ed25519.getPublicKey(privateKey))}`);
    // The server ends the pairing at its expiry (the poll then fails with its message); this machine's clock may differ.
    const giveUpAt = Date.now() + MACHINE_PAIRING_TTL_MS + 60_000;
    while (Date.now() < giveUpAt) {
      const result = await pairingRequest<EnrolledPairing | { state: 'pending' }>('poll', { userId: token.userId, pairingId: token.pairingId });
      if (result.state === 'enrolled') {
        if (result.machineId !== pending.machineId || result.userId !== token.userId || result.grant.grant.signingPublicKey !== credentialProtocolBase64.encode(ed25519.getPublicKey(privateKey))) throw new Error('Pairing response does not match this machine');
        await savePrivateJson(CONFIG_PATH, { version: 4, apiUrl: result.apiUrl, accountUrl: result.accountUrl, handle: result.handle, userId: result.userId, relayUrl: result.relayUrl, rootPublicKey: result.rootPublicKey, machine: { id: pending.machineId, label: pending.label, signingPrivateKey: pending.signingPrivateKey, exchangePrivateKey: pending.exchangePrivateKey, grant: result.grant } } satisfies MachineConfig);
        await rm(PAIRING_PATH, { force: true });
        console.log(`Linked ${pending.label} to ${result.handle}. No account recovery key was stored on this machine.`);
        await startMachine();
        console.log('To let agents use Chrome on this computer, run: gitspace browser install');
        return;
      }
      await Bun.sleep(2_000);
    }
    throw new Error('Pairing expired. Create a new pairing command in the browser.');
  });
machine.command('start').description('Start the installed team-managed runtime').action(startMachine);
machine.command('stop').description('Stop this machine runtime').action(stopMachine);
machine.command('recover').description('Build and activate selected tenant releases from a ready source workspace')
  .requiredOption('--source <path>', 'GitSpace source checkout held by this machine')
  .requiredOption('--workspace <id>', 'Workspace id of that checkout in your team')
  .option('--targets <targets>', 'Comma-separated release targets: worker, machine, frontend', 'machine')
  .action(async (options: { source: string; workspace: string; targets: string }) => {
    const targets = options.targets.split(',').map(target => releaseTargetSchema.parse(target.trim()));
    const source = resolve(options.source);
    const entrypoint = join(source, 'packages/account-machine/src/source-recovery.ts');
    if (!existsSync(entrypoint)) throw new Error('Recovery requires a GitSpace source checkout containing the source-recovery entrypoint');
    const config = await loadConfig();
    let bun: string;
    let environment = { ...process.env };
    if (config) {
      if (!await runningHost()) throw new Error('Start the machine before source recovery so it can stage and activate the complete release.');
      const installed = JSON.parse(await readFile(join(CONFIG_ROOT, 'runtime-selection.json'), 'utf8')) as { path: string };
      bun = join(installed.path, 'bin/bun');
      environment = {
        ...environment,
        GITSPACE_ENVIRONMENT_ROOT: join(CONFIG_ROOT, 'machine'),
        GITSPACE_MACHINE_ID: config.machine.id,
        GITSPACE_MACHINE_SIGNING_PRIVATE_KEY: config.machine.signingPrivateKey,
        GITSPACE_CONTROL_URL: config.apiUrl,
        GITSPACE_USER_ID: config.userId,
      };
    } else {
      // Provider consoles already carry the linked machine environment; no local enrollment is invented.
      for (const name of ['GITSPACE_ENVIRONMENT_ROOT', 'GITSPACE_MACHINE_ID', 'GITSPACE_MACHINE_SIGNING_PRIVATE_KEY', 'GITSPACE_CONTROL_URL', 'GITSPACE_USER_ID']) {
        if (!environment[name]) throw new Error(`Recovery needs a linked machine or its provider-console environment (${name} is missing)`);
      }
      const installedBun = Bun.which('bun');
      if (!installedBun) throw new Error('The linked machine runtime must provide Bun for source recovery');
      bun = installedBun;
    }
    console.log('Preparing source recovery dependencies; the current host and tenant selection remain active.');
    const install = Bun.spawn([bun, 'install', '--frozen-lockfile'], { cwd: source, env: environment, stdout: 'inherit', stderr: 'inherit' });
    if (await install.exited !== 0) throw new Error('Recovery source dependency installation failed; the existing host was not changed');
    const recovery = Bun.spawn([bun, entrypoint, options.workspace, source, targets.join(',')], { cwd: source, env: environment, stdout: 'inherit', stderr: 'inherit' });
    if (await recovery.exited !== 0) throw new Error('Source recovery did not confirm activation; inspect the team\'s deployment progress for the selected targets.');
  });
/** A release as status names it: its label and short sha, or the channel build a machine runs without a release. */
function releaseName(sha: string | null, status: MachineDeploymentStatus | null): string {
  if (sha === null) return 'channel build';
  const label = status?.releases.find(release => release.sha === sha)?.label;
  return label ? `${label} (${sha.slice(0, 12)})` : sha.slice(0, 12);
}
machine.command('check-sandbox').description('Try to leave a workspace\'s command sandbox on this computer, and say what held').action(async () => {
  // An installed command tries the supervisor of the release its machine runs, which updates without the runtime this
  // command runs on; one from a source checkout, that checkout's.
  const runtimeRoot = dirname(dirname(process.execPath));
  const machineRoot = existsSync(join(runtimeRoot, 'machine', 'machine-worker.js')) ? await selectedMachineRoot(runtimeRoot) : null;
  if (machineRoot !== null) process.env.GITSPACE_SUPERVISOR_WORKER_ENTRY = join(machineRoot, 'machine-worker.js');
  const programs = [machineRoot ?? join(import.meta.dir, '../../..'), dirname(process.execPath)];
  const { text, held } = describeSandboxCheck(await checkCommandSandbox({ programs, launchers: LAUNCHERS }));
  console.log(text);
  if (!held) process.exitCode = 1;
});
machine.command('allow-full-sandbox').description('On Ubuntu: let GitSpace apply the whole command sandbox, once, as an administrator of this computer')
  .option('--print', 'Only print the AppArmor profile, to load it another way')
  .action(async (options: { print?: boolean }) => {
    const { text, done } = await allowFullSandbox(LAUNCHERS, { print: options.print === true });
    console.log(text);
    if (!done) process.exitCode = 1;
  });
machine.command('allow-docker').description('Set this computer up, once, so that each project here gets a Docker of its own; asks for an administrator where the system does')
  .option('--print', 'Only print what an administrator would run')
  .action(async (options: { print?: boolean }) => {
    const environmentRoot = join(CONFIG_ROOT, 'machine');
    const { text, done } = await allowDocker(environmentRoot, LAUNCHERS, { print: options.print === true, attempt: () => tryContainerEngine(environmentRoot, LAUNCHERS) });
    console.log(text);
    if (!done) process.exitCode = 1;
  });
machine.command('status').description('Show local runtime, relay status, and the running and desired releases').action(async () => {
  const config = await requireConfig();
  const host = await runningHost();
  const updating = await updateProcess() !== null;
  const health = async (url: URL, headers?: (timestamp: number) => HeadersInit): Promise<string> => {
    try {
      const response = await sendSigned(accountClock, timestamp => fetch(url, { headers: headers?.(timestamp), signal: AbortSignal.timeout(5_000) }));
      return response.ok ? 'reachable' : `HTTP ${response.status}`;
    } catch { return 'unreachable'; }
  };
  /** What the daemon's machine process says of itself in its health answer: the release it runs (undefined when it
   * gives none) and its command sandbox (null when it reports none, as a release older than the report does). */
  const runningHealth = async (url: string): Promise<{ release: string | null | undefined; sandbox: CommandSandboxReport | null }> => {
    try {
      const body: unknown = await (await fetch(new URL('/health', url), { signal: AbortSignal.timeout(5_000) })).json();
      if (typeof body !== 'object' || body === null) return { release: undefined, sandbox: null };
      const release = 'machineRelease' in body && (typeof body.machineRelease === 'string' || body.machineRelease === null) ? body.machineRelease : undefined;
      const sandbox = 'commandSandbox' in body && typeof body.commandSandbox === 'string' ? parseCommandSandbox(body.commandSandbox) : null;
      return { release, sandbox };
    } catch { return { release: undefined, sandbox: null }; }
  };
  // Status answers in seconds even when the account does not.
  const authority = new CloudSpaceCheckpointAuthority({
    baseUrl: config.apiUrl, userId: config.userId, machineId: config.machine.id, signingPrivateKey: credentialProtocolBase64.decode(config.machine.signingPrivateKey), clock: accountClock,
    fetcher: Object.assign((input: string | URL | Request, init?: RequestInit) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }), { preconnect: fetch.preconnect }),
  });
  const tunnelUrl = new URL(`/tunnel/${encodeURIComponent(config.machine.id)}/health`, config.relayUrl);
  const [relay, tunnel, running, deployment] = await Promise.all([
    health(new URL('/health', config.relayUrl)),
    health(tunnelUrl, timestamp => ({
      authorization: createRelayAuthorization(credentialProtocolBase64.decode(config.machine.signingPrivateKey), `${tunnelUrl.pathname}${tunnelUrl.search}`, timestamp),
      'x-gitspace-machine-grant': Buffer.from(JSON.stringify(config.machine.grant)).toString('base64url'),
    })),
    host?.url ? runningHealth(host.url) : undefined,
    authority.deploymentStatus().then(status => ({ status, error: null }), (error: unknown) => ({ status: null, error: error instanceof Error ? error.message : String(error) })),
  ]);
  const { status } = deployment;
  const desired = status?.desired.machine ?? null;
  const failed = status?.releases.find(release => release.sha === desired && release.status.machines[config.machine.id] === 'failed');
  const lines = [
    `Machine: ${config.machine.label}`,
    `Daemon: ${host?.waiting ? `starting (pid ${host.pid}): GitSpace does not answer yet (${host.waiting}); it asks again until it does` : host ? `running (pid ${host.pid}${host.url ? `, rpc ${host.url}` : ''})` : updating ? 'starting (an update is under way)' : 'stopped'}`,
    `Running release: ${!host || host.waiting ? `none (daemon ${host || updating ? 'starting' : 'stopped'})` : running?.release === undefined ? 'unknown (the daemon did not answer)' : releaseName(running.release, status)}`,
    ...(running ? [`Command sandbox: ${commandSandboxLabel(running.sandbox)}. ${commandSandboxDetail(running.sandbox)}`, ...running.sandbox !== 'lost' && commandSandboxWarns(running.sandbox) ? ['Warning: this machine does not keep projects apart.'] : []] : []),
    `Desired release: ${!status ? `unknown (${deployment.error})` : desired === null ? 'none selected' : releaseName(desired, status)}`,
    ...(failed ? [`Release update failed: ${failed.machineErrors?.[config.machine.id] ?? 'no reason recorded'}`] : []),
    `Relay service: ${relay}`,
    `Machine tunnel: ${tunnel}`,
    `Account: ${config.accountUrl}`,
    `Log: ${LOG_PATH}`,
  ];
  console.log(lines.join('\n'));
});
machine.command('remove').description('Stop and revoke this computer; retain its local workspace files').action(async () => {
  const config = await requireConfig();
  await stopMachine();
  const path = '/v1/machines/revoke';
  const signingPrivateKey = credentialProtocolBase64.decode(config.machine.signingPrivateKey);
  const response = await sendSigned(accountClock, timestamp => fetch(new URL(path, config.apiUrl), { method: 'POST', headers: { authorization: createRelayAuthorization(signingPrivateKey, path, timestamp), 'content-type': 'application/json' }, body: JSON.stringify({ userId: config.userId, machineId: config.machine.id }), signal: AbortSignal.timeout(30_000) }));
  const result = await response.json() as { status?: string; error?: { message?: string } };
  if (!response.ok || result.status !== 'ok') throw new Error(result.error?.message ?? 'Machine revocation failed; local identity retained');
  await rm(CONFIG_PATH);
  console.log('Machine revoked. Local workspace files and runtime installation were retained.');
});
const machineMcpEnv = machine.command('mcp').description('MCP servers this computer runs').command('env')
  .description(`Values an MCP server pinned to this computer takes from it, kept in ${join('~', '.gitspace', 'mcp')}; never sent to GitSpace`);
machineMcpEnv.command('set').description('Set a value: pipe it in or type it, then Ctrl-D')
  .argument('<connection>', 'The connection id, as the start error names it').argument('<name>', 'The value name the connection binds')
  .action(async (connectionId: string, name: string) => {
    if (process.stdin.isTTY) console.error(`Type ${name}'s value, then Ctrl-D:`);
    await setMachineMcpEnv(machineMcpEnvRoot(), connectionId, name, (await Bun.stdin.text()).replace(/\r?\n$/u, ''));
    console.log(`Set ${name} for ${connectionId}. The server gets it at its next start.`);
  });
machineMcpEnv.command('list').description('List the value names set for a connection; values never show')
  .argument('<connection>', 'The connection id')
  .action(async (connectionId: string) => {
    const names = await listMachineMcpEnv(machineMcpEnvRoot(), connectionId);
    console.log(names.length ? names.join('\n') : `No values are set for ${connectionId} on this computer`);
  });
machineMcpEnv.command('unset').description('Remove a value')
  .argument('<connection>', 'The connection id').argument('<name>', 'The value name')
  .action(async (connectionId: string, name: string) => {
    console.log(await unsetMachineMcpEnv(machineMcpEnvRoot(), connectionId, name) ? `Removed ${name} for ${connectionId}` : `${name} was not set for ${connectionId}`);
  });
program.command('open').description('Open your team in the browser').option('--print', 'Print the account URL').action(async (options: { print?: boolean }) => {
  const config = await requireConfig();
  if (!options.print) await openBrowser(config.accountUrl);
  console.log(config.accountUrl);
});
/** Runs a desktop helper (the file manager, the clipboard) when this computer has it; answers whether it ran. Exit
 * codes are not read: Windows' explorer.exe answers 1 after opening its window. */
async function desktop(command: string[], input?: string): Promise<boolean> {
  if (!Bun.which(command[0]!)) return false;
  await Bun.spawn(command, { cwd: homedir(), stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'ignore', stderr: 'ignore' }).exited;
  return true;
}
const browser = program.command('browser').description('The GitSpace extension for Chrome on this computer');
browser.command('install').description('Put your team\'s Chrome extension in ~/gitspace/chrome-extension and show it; this computer keeps it up to date').action(async () => {
  const config = await requireConfig();
  const relay = new BrowserRelaySupervisor({ environmentRoot: join(CONFIG_ROOT, 'machine'), machineId: config.machine.id, accountUrl: config.accountUrl, enabled: true });
  const { chromeExtensionPath } = await relay.setup();
  await relay.offerPairing({ baseUrl: config.apiUrl, userId: config.userId, machineId: config.machine.id, signingPrivateKey: credentialProtocolBase64.decode(config.machine.signingPrivateKey), clock: accountClock });
  // Chrome opens no chrome:// page it is handed from outside, so the steps go through its menu.
  const mac = process.platform === 'darwin';
  const windows = Boolean(process.env.WSL_DISTRO_NAME);
  const shown = mac ? await desktop(['open', '-R', relay.extensionPath])
    : windows ? await desktop(['explorer.exe', `/select,${chromeExtensionPath}`])
    : await desktop(['xdg-open', dirname(relay.extensionPath)]);
  const copied = mac ? await desktop(['pbcopy'], chromeExtensionPath)
    : windows ? await desktop(['clip.exe'], chromeExtensionPath)
    : await desktop(['wl-copy', chromeExtensionPath]) || await desktop(['xclip', '-selection', 'clipboard'], chromeExtensionPath);
  const paste = mac ? 'press ⌘⇧G and paste its path' : windows ? 'paste its path into the folder box' : 'paste its path';
  console.log(`Your GitSpace Chrome extension is ready: ${chromeExtensionPath}
${shown ? `${mac ? 'Finder' : windows ? 'File Explorer' : 'Your file manager'} shows it. ` : ''}${copied ? 'Its path is on your clipboard.' : ''}

Add it to Chrome now (its pairing waits 10 minutes; run this again after that):
  1. In Chrome, open the ⋮ menu, Extensions, Manage Extensions, and turn on Developer mode (top right).
  2. Click Load unpacked and choose the chrome-extension folder (${paste}).
  3. GitSpace opens in a new tab: check the fingerprint matches the one in the extension, then choose its projects.

This computer keeps the extension up to date.`);
});
const service = program.command('service').description('Call a workspace service from apps, scripts and agents');
const DURATION_UNIT_SECONDS: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600 };
service.command('token <service>').description('Mint a GitSpace-signed token for a workspace service; send it as the GitSpace-Ingress header to routes that set tokens: true')
  .requiredOption('--sub <subject>', 'Who the token is for, e.g. ios-dev')
  .option('--ttl <duration>', 'Lifetime: 90s, 30m, 8h or plain seconds, from 60s to 8h (default 8h)')
  .option('--refresh', 'Also issue a 7-day refresh token')
  .option('--port <name>', 'Service port name (default: the service\'s first http port)')
  .option('--project <id>', 'Project id (default: GITSPACE_PROJECT_ID)')
  .option('--workspace <id>', 'Workspace id (default: GITSPACE_WORKSPACE_ID)')
  .action(async (name: string, options: { sub: string; ttl?: string; refresh?: boolean; port?: string; project?: string; workspace?: string }) => {
    let ttlSeconds: number | undefined;
    if (options.ttl !== undefined) {
      const match = /^(\d+)([smh]?)$/.exec(options.ttl.trim());
      ttlSeconds = match ? Number(match[1]) * (DURATION_UNIT_SECONDS[match[2] ?? ''] ?? 1) : Number.NaN;
      if (!(ttlSeconds >= SERVICE_TOKEN_MIN_TTL_S && ttlSeconds <= SERVICE_TOKEN_MAX_TTL_S)) throw new Error(`--ttl must be a duration from 60s to 8h, like 90s, 30m, 8h or plain seconds; got ${options.ttl}`);
    }
    const projectId = options.project ?? process.env.GITSPACE_PROJECT_ID;
    const workspaceId = options.workspace ?? process.env.GITSPACE_WORKSPACE_ID;
    if (!projectId || !workspaceId) throw new Error('No workspace: run this in a workspace terminal or agent command, or pass both --project and --workspace');
    const request = ServiceTokenRequestSchema.parse({ service: name, subject: options.sub, ...(options.port === undefined ? {} : { port: options.port }), ...(ttlSeconds === undefined ? {} : { ttlSeconds }), ...(options.refresh ? { refresh: true } : {}) });
    // Inside a workspace's command the machine mints it, for that workspace alone: the machine's key is out of reach.
    const gateway = process.env.GITSPACE_WORKSPACE_GATEWAY;
    if (gateway && workspaceId === process.env.GITSPACE_WORKSPACE_ID) {
      const [name = '', value = ''] = (await readFile(join(gateway, 'authorization'), 'utf8')).trim().split(': ');
      const response = await fetch('http://localhost/service-token', { method: 'POST', unix: join(gateway, 'gateway.sock'), headers: { [name]: value, 'content-type': 'application/json' }, body: JSON.stringify(request) });
      const text = await response.text();
      if (!response.ok) throw new Error(text || `The machine answered ${response.status}`);
      console.log(JSON.stringify(JSON.parse(text), null, 2));
      return;
    }
    const config = await requireConfig();
    const authority = new CloudSpaceCheckpointAuthority({ baseUrl: config.apiUrl, userId: config.userId, machineId: config.machine.id, signingPrivateKey: credentialProtocolBase64.decode(config.machine.signingPrivateKey), clock: accountClock });
    const grant = await authority.mintServiceToken(projectId, workspaceId, request);
    console.log(JSON.stringify(grant, null, 2));
  });
const operatorCredits = program.command('operator').description('Platform operator actions, signed with the platform admin key').command('credits').description('GitSpace credits on the platform ledger');
operatorCredits.command('grant <tenant> <usd>').description('Add dollars of GitSpace credits to an account; the key comes from GITSPACE_ADMIN_PRIVATE_KEY')
  .requiredOption('--reason <text>', 'Why, recorded with the grant')
  .requiredOption('--by <who>', 'Who grants, recorded with the grant, e.g. your email')
  .requiredOption('--platform <url>', 'The tenant platform origin, e.g. https://platform.gssh.dev')
  .action(async (tenant: string, usd: string, options: { reason: string; by: string; platform: string }) => {
    const adminPrivateKey = process.env.GITSPACE_ADMIN_PRIVATE_KEY;
    if (!adminPrivateKey) throw new Error('Set GITSPACE_ADMIN_PRIVATE_KEY to the platform admin key (base64) to sign the grant');
    console.log(JSON.stringify(await grantOperatorCredits({ platformUrl: options.platform, tenant, usd, reason: options.reason, grantedBy: options.by, adminPrivateKey }), null, 2));
  });
program.command('doctor').description('Check this machine installation and its connection to your team').action(async () => {
  const config = await loadConfig();
  const checks: Array<[string, 'ok' | 'warn' | 'fail', string]> = [['machine', config ? 'ok' : 'warn', config?.machine.label ?? 'Link from Settings > Machines in your team']];
  for (const tool of ['git', 'ssh', 'ssh-agent', 'ssh-add', 'ssh-keygen']) checks.push([tool, Bun.which(tool) ? 'ok' : 'fail', Bun.which(tool) ?? 'Install Git and the OpenSSH client']);
  const lfs = gitLfsStatus();
  checks.push(['git-lfs', lfs ? 'fail' : 'ok', lfs ?? Bun.which('git-lfs') ?? '']);
  try {
    const selection = JSON.parse(await readFile(join(CONFIG_ROOT, 'runtime-selection.json'), 'utf8')) as { path: string };
    const bun = join(selection.path, 'bin/bun');
    checks.push(['bun', existsSync(bun) ? 'ok' : 'fail', bun]);
    const native = join(await selectedMachineRoot(selection.path), 'machine-native.json');
    checks.push(['native selection', existsSync(native) ? 'ok' : 'warn', existsSync(native) ? native : 'Legacy bootstrap: recover the tenant machine from source before upgrading its host']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    checks.push(['runtime', 'warn', 'Not installed yet; machine setup/start downloads it']);
  }
  if (config) for (const [name, url] of [['control', new URL('/health', config.apiUrl)], ['relay', new URL('/health', config.relayUrl)]] as const) {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(5_000) }); checks.push([name, response.ok ? 'ok' : 'fail', `HTTP ${response.status}`]); } catch { checks.push([name, 'fail', 'Unreachable']); }
  }
  for (const [name, status, detail] of checks) console.log(`${status.padEnd(4)} ${name.padEnd(10)} ${detail}`);
  if (checks.some(([, status]) => status === 'fail')) process.exitCode = 1;
});
try { await program.parseAsync(process.argv); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
