import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { cp, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { closeSync, existsSync, openSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { hashArtifactPath, DeploymentSqliteConnection, prepareBootstrapMigration } from '@gitspace/deployment';
import { prepareMachineNativeRuntime } from '../../deployment/src/native-runtime.js';
import { executableManifestPath, sha256 } from '@gitspace/deployment/manifest';
import { assembleMachineGenerationFrom, MACHINE_ASSEMBLY_COMMAND } from '@gitspace/deployment/machine-assembly';
import { z } from 'zod';
import { alive, isMachineProcess, startedWith } from './machine-process.js';
import { machineSecretEnvironment } from './machine-secrets.js';

const UPDATE_FAILURE = 'machine-update-failure.json';
/** `machine-update-failure.json`: the release an update failed to apply and why, which the next generation's release
 * follower reports to the account. Updaters older than `at` wrote it without one. `unanswered`: how many times in a row
 * the release's update ended for a reason that says nothing about the release: the account did not answer while it
 * started, or it was cut short before that. The follower tries it again before it reports it (`UNANSWERED_UPDATES`). */
export const machineUpdateFailureSchema = z.object({
  sha: z.string().nullable(),
  hash: z.string(),
  error: z.string(),
  at: z.string().optional(),
  unanswered: z.number().int().positive().optional(),
});
type MachineUpdateFailure = z.infer<typeof machineUpdateFailureSchema>;

async function updateFailure(root: string): Promise<MachineUpdateFailure | null> {
  return machineUpdateFailureSchema.nullable().catch(null).parse(await readJson(join(root, UPDATE_FAILURE)));
}

/** `candidate`'s failure for a reason that says nothing about its release, counted on from the last one. */
async function countedFailure(root: string, candidate: MachineSelection, error: string): Promise<MachineUpdateFailure> {
  const before = await updateFailure(root);
  return { sha: candidate.releaseSha, hash: candidate.hash, error, at: new Date().toISOString(), unanswered: (before?.hash === candidate.hash ? before.unanswered ?? 0 : 0) + 1 };
}

/** `host-waiting.json`: the host whose machine waits for the account to answer before it is ready, since when it last
 * asked and why it asks again. */
const hostWaitingSchema = z.object({ pid: z.number().int(), at: z.string(), why: z.string() });
export type HostWaiting = z.infer<typeof hostWaitingSchema>;
export interface MachineSelection {
  version: 1;
  path: string;
  hash: string;
  releaseSha: string | null;
  /** The Bun executable this generation runs on, when the updater names it: a generation built for another Bun than
   * its predecessor's is started on the `bin/bun` of the machine runtime it was built in. Absent: the Bun of the
   * process that starts it. */
  bun?: string;
}
export interface HostMachine {
  pid: number;
  hostPid: number;
  url: string;
  hash: string;
}
interface UpdateTransaction {
  version: 1;
  pid: number;
  hostPid: number;
  machinePid: number;
  predecessor: MachineSelection;
  candidate: MachineSelection;
  phase: 'prepared' | 'stopped' | 'checkpointed' | 'starting' | 'committed' | 'rollback';
  checkpoint: string;
  checkpointComplete?: boolean;
  successorPid?: number;
  legacyHostEntry?: string;
  migration?: boolean;
  error?: string;
  stopRequested?: boolean;
  /** The runtime the candidate was built in, which the computer's `runtime-selection.json` (beside the environment root;
   * only a computer set up with `gitspace machine setup` has one) names once the update has committed. Set when the
   * candidate runs on its runtime's own Bun. */
  runtimeSelection?: { path: string };
}

/** The machine runtime (`gitspace machine setup`'s layout: `bin/bun`, `host.js`, and the generation at `machine/`)
 * `selection` was built in, when it runs on that runtime's Bun. */
function selectionRuntime(selection: MachineSelection): string | null {
  if (!selection.bun) return null;
  const runtime = dirname(selection.path);
  return selection.bun === join(runtime, 'bin', 'bun') && existsSync(join(runtime, 'host.js')) ? runtime : null;
}

/** Points `environment` at the machine runtime `selection` was built in, if any, as `gitspace machine start` sets it for
 * that runtime: its bundle and trust anchor, and its `bin/` on PATH in place of the previous runtime's. */
export async function useSelectionRuntime(selection: MachineSelection, environment: NodeJS.ProcessEnv): Promise<void> {
  const runtime = selectionRuntime(selection);
  if (!runtime) return;
  const previousBin = environment.GITSPACE_BUNDLE_ROOT ? join(environment.GITSPACE_BUNDLE_ROOT, 'bin') : null;
  const bin = join(runtime, 'bin');
  environment.GITSPACE_BUNDLE_ROOT = runtime;
  environment.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH = sha256(await readFile(executableManifestPath(selection.path)));
  environment.PATH = [bin, ...(environment.PATH ?? '').split(delimiter).filter((entry) => entry && entry !== bin && entry !== previousBin)].join(delimiter);
}
export async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${crypto.randomUUID()}`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  await syncEntry(dirname(path));
}
async function syncEntry(path: string): Promise<void> {
  const entry = await open(path, 'r');
  try {
    await entry.sync();
  } finally {
    await entry.close();
  }
}
async function syncTree(path: string): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await syncTree(join(path, entry.name));
    else if (entry.isFile()) await syncEntry(join(path, entry.name));
  }
  await syncEntry(path);
}
/** Writes a generation's files to the disk, where the release that fetched them may not have them yet: a power cut
 * during the update could otherwise leave it naming files that are empty. */
async function syncSelection(selection: MachineSelection): Promise<void> {
  const runtime = selectionRuntime(selection);
  await syncTree(runtime ?? selection.path);
  const manifest = executableManifestPath(selection.path);
  if (!runtime && existsSync(manifest)) await syncEntry(manifest);
  await syncEntry(dirname(runtime ?? selection.path));
}
export async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export async function verifyMachine(selection: MachineSelection): Promise<void> {
  const hash = await hashArtifactPath(selection.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (hash !== selection.hash) throw new Error(`The machine files at ${selection.path} are damaged`);
  for (const file of ['host-runtime.js', 'machine-update.js', 'machine-bootstrap.js', 'machine.js', 'machine-worker.js']) {
    if (!existsSync(join(selection.path, file))) throw new Error(`The machine files at ${selection.path} lack ${file}`);
  }
}

/** OS-owned SQLite locks disappear on process death, unlike stale PID files. Never unlink these files. */
export function acquireMachineLock(root: string, name: 'host' | 'update'): () => void {
  const connection = new DeploymentSqliteConnection(join(root, `${name}-writer-lock.sqlite`), { strict: true });
  try {
    connection.database.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  } catch (error) {
    connection.close();
    throw new Error(`Another ${name} process owns this machine`, { cause: error });
  }
  return () => connection.close();
}
const children = new Map<number, ChildProcess>();
async function detached(entry: string, environment: NodeJS.ProcessEnv, bun = process.execPath): Promise<number> {
  const root = environment.GITSPACE_ENVIRONMENT_ROOT!;
  const logPath =
    environment.GITSPACE_MACHINE_LOG_PATH ??
    (environment.GITSPACE_MACHINE_PID_PATH
      ? join(dirname(environment.GITSPACE_MACHINE_PID_PATH), 'machine.log')
      : join(root, 'machine.log'));
  const log = openSync(logPath, 'a', 0o600);
  try {
    const child = spawn(bun, [entry], { env: environment, detached: true, stdio: ['ignore', log, log] });
    const started = Promise.withResolvers<void>();
    child.once('spawn', started.resolve);
    child.once('error', started.reject);
    await started.promise;
    if (!child.pid) throw new Error('Unable to start complete machine process');
    children.set(child.pid, child);
    child.once('exit', () => children.delete(child.pid!));
    child.unref();
    return child.pid;
  } finally {
    closeSync(log);
  }
}

/** Whether a machine update is pending: running, or interrupted after it stopped anything, which bootstrap recovery
 * finishes when the host next starts. An update whose updater ended before it stopped anything left the running
 * machine as it was: its transaction is cleared, and its failure recorded for the release follower to report, so the
 * machine follows releases again instead of waiting for a host restart. `byHost`: the host it is to replace asks, whose
 * running says that nothing was stopped, and which the update names until its updater has started. */
export async function machineUpdatePending(root: string, byHost = false): Promise<boolean> {
  const path = join(root, 'machine-update.json');
  if (!existsSync(path)) return false;
  let release: () => void;
  try {
    release = acquireMachineLock(root, 'update');
  } catch {
    return true;
  }
  try {
    const transaction = await readJson<UpdateTransaction>(path);
    if (!transaction) return false;
    const updaterRuns = transaction.pid === process.pid ? !byHost : await isMachineProcess(root, transaction.pid);
    if (updaterRuns || transaction.phase !== 'prepared' || (transaction.stopRequested && !byHost) || transaction.migration) return true;
    await atomicJson(join(root, UPDATE_FAILURE), await countedFailure(root, transaction.candidate, 'The updater ended before it stopped the running machine, which kept running unchanged'));
    await rm(path, { force: true });
    return false;
  } finally {
    release();
  }
}

/** How long a host leaves an update whose updater is gone. `gitspace machine stop` ends the updater first and the host
 * right after. */
export const UPDATER_GONE_MS = 10_000;

/** For the host an update started: hands the update to a new updater, this generation's own, when the one that started
 * it is gone. It held the update lock, which ends with its process. The new one finishes the update when this host
 * serves, and goes back otherwise. An update this host itself follows next is another's. */
export async function replaceGoneUpdater(root: string, selection: MachineSelection): Promise<void> {
  const path = join(root, 'machine-update.json');
  let release: () => void;
  try {
    release = acquireMachineLock(root, 'update');
  } catch {
    return;
  }
  try {
    const transaction = await readJson<UpdateTransaction>(path);
    if (transaction?.successorPid !== process.pid) return;
    // Its pid may be another process's by now, and would keep the new updater out.
    await atomicJson(path, { ...transaction, pid: 0 } satisfies UpdateTransaction);
  } finally {
    release();
  }
  const environment = { ...process.env };
  delete environment.GITSPACE_UPDATE_HANDOFF;
  delete environment.GITSPACE_UPDATE_MACHINE_URL;
  updateEvent('updater-replaced', { updater: await detached(join(selection.path, 'machine-update.js'), environment, selection.bun) });
}

/** A pid no process has, on Linux or macOS. */
const NO_PROCESS = 2 ** 30;

/** What whoever starts the machine finds of an update. `running`: an updater runs, or its host does, and brings the
 * machine up. `interrupted`: the candidate's updater is to go on; the pids the update recorded that are no longer this
 * machine's are cleared, so that no release's updater waits for or signals another process. `none`: the selected release
 * starts; an interrupted update whose candidate's files are damaged is undone here, and fetched anew when it is tried
 * again. The update lock says whether an updater runs; one just started holds it a moment later than the update names it. */
export async function settleInterruptedUpdate(root: string): Promise<'running' | 'interrupted' | 'none'> {
  const path = join(root, 'machine-update.json');
  if (!existsSync(path)) return 'none';
  let release: () => void;
  try {
    release = acquireMachineLock(root, 'update');
  } catch {
    return 'running';
  }
  try {
    const recorded = await readJson<UpdateTransaction>(path);
    if (!recorded) return 'none';
    if (await isMachineProcess(root, recorded.pid) || await isMachineProcess(root, recorded.hostPid)) return 'running';
    const { successorPid, ...rest } = recorded;
    const transaction: UpdateTransaction = {
      ...rest, pid: NO_PROCESS, hostPid: NO_PROCESS, machinePid: await isMachineProcess(root, recorded.machinePid) ? recorded.machinePid : NO_PROCESS,
      ...(successorPid !== undefined && await isMachineProcess(root, successorPid) ? { successorPid } : {}),
    };
    const damage = await verifyMachine(transaction.candidate).then(() => null, (error: unknown) => error);
    if (damage === null) {
      await atomicJson(path, transaction);
      return 'interrupted';
    }
    // The computer's runtime is the candidate's by then, or its host is from before complete updates.
    if (transaction.migration || (transaction.phase === 'committed' && transaction.runtimeSelection)) throw damage;
    updateEvent('damaged', { phase: transaction.phase, candidate: transaction.candidate.releaseSha, error: String(damage) });
    if (transaction.successorPid) await stopHost(root, transaction.successorPid, undefined, true);
    if (transaction.checkpointComplete) await restore(root, transaction.checkpoint);
    await atomicJson(join(root, 'host-selection.json'), transaction.predecessor);
    await atomicJson(join(root, UPDATE_FAILURE), await countedFailure(root, transaction.candidate, `The update was interrupted: ${String(damage)}`));
    await removeCandidate(root, transaction);
    await rm(path, { force: true });
    await rm(transaction.checkpoint, { recursive: true, force: true });
    return 'none';
  } finally {
    release();
  }
}

/** Removes a candidate that was downloaded, or built with its own runtime. Nothing runs from it. */
async function removeCandidate(root: string, { candidate, predecessor }: UpdateTransaction): Promise<void> {
  if (candidate.path === predecessor.path) return;
  if (dirname(candidate.path) === join(root, 'candidates')) {
    await rm(executableManifestPath(candidate.path), { force: true });
    await rm(candidate.path, { recursive: true, force: true });
  } else if (dirname(dirname(candidate.path)) === join(dirname(root), 'runtimes')) await rm(dirname(candidate.path), { recursive: true, force: true });
}

/** Secrets never enter the update journal; recovery reads the private host control credential. A candidate naming a
 * Bun (`MachineSelection.bun`) is checked to start on it before anything stops. */
export async function requestMachineUpdate(candidate: MachineSelection, hostUrl: string, token: string): Promise<void> {
  await verifyMachine(candidate);
  await prepareMachineNativeRuntime(candidate.path, candidate.bun);
  const root = process.env.GITSPACE_ENVIRONMENT_ROOT;
  if (!root) throw new Error('GITSPACE_ENVIRONMENT_ROOT is required');
  const release = acquireMachineLock(root, 'update');
  try {
    const pending = await readJson<UpdateTransaction>(join(root, 'machine-update.json'));
    if (pending) {
      if (await isMachineProcess(root, pending.pid)) return;
      throw new Error('An interrupted complete-machine update requires bootstrap recovery');
    }
    let environment: NodeJS.ProcessEnv = { ...process.env, ...machineSecretEnvironment() };
    let hostPid = Number(process.env.GITSPACE_HOST_PID);
    let legacyHostEntry: string | undefined;
    if (!hostPid) {
      hostPid = process.ppid;
      const parent = await startedWith(hostPid);
      legacyHostEntry = parent.args.find((arg) => arg.endsWith('/host.js'));
      if (
        !legacyHostEntry ||
        parent.environment.GITSPACE_ENVIRONMENT_ROOT !== root ||
        parent.environment.GITSPACE_MACHINE_ID !== process.env.GITSPACE_MACHINE_ID
      ) {
        throw new Error('Cannot authenticate legacy host parent identity');
      }
      environment = {
        ...process.env, ...machineSecretEnvironment(),
        ...parent.environment,
        GITSPACE_CONTROL_TOKEN: token,
        GITSPACE_RPC_PORT: parent.environment.GITSPACE_RPC_PORT,
        GITSPACE_RPC_HOST: parent.environment.GITSPACE_RPC_HOST,
        GITSPACE_WEB_PORT: parent.environment.GITSPACE_WEB_PORT,
      };
      environment.GITSPACE_BUNDLE_ROOT ??= dirname(legacyHostEntry);
      // Native old CLIs did not pass a PID path; only adopt the conventional file if it names this host.
      const pidPath = join(dirname(root), 'machine.pid');
      if (
        !environment.GITSPACE_MACHINE_PID_PATH &&
        existsSync(pidPath) &&
        Number(await readFile(pidPath, 'utf8')) === hostPid
      )
        environment.GITSPACE_MACHINE_PID_PATH = pidPath;
      // Legacy recovery installs predate embedded machine anchors. Pin the
      // already-installed local manifest only after authenticating its live host;
      // this is not a claim of a publisher-signed channel release.
      environment.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH ??= sha256(
        await readFile(executableManifestPath(join(environment.GITSPACE_BUNDLE_ROOT!, 'machine'))),
      );
    } else if (hostPid !== process.pid) {
      // Child RPC bindings are ephemeral. Host startup bindings are passed separately, never inferred from them.
      environment.GITSPACE_RPC_PORT = process.env.GITSPACE_HOST_RPC_PORT;
      environment.GITSPACE_RPC_HOST = process.env.GITSPACE_HOST_RPC_HOST;
      environment.GITSPACE_WEB_PORT = process.env.GITSPACE_HOST_WEB_PORT;
    }
    const selected =
      (await readJson<MachineSelection>(join(root, 'host-selection.json'))) ??
      (await readJson<MachineSelection>(join(root, 'machine-selection.json')));
    if (!selected) throw new Error('Missing predecessor machine selection');
    if (legacyHostEntry && candidate.bun) throw new Error('This machine\'s host predates complete-host updates and cannot move to another Bun');
    // The running machine runs on this process's Bun: a rollback restarts it there, whichever Bun the updater runs on.
    const predecessor: MachineSelection = { ...selected, bun: selected.bun ?? process.execPath };
    if (legacyHostEntry) {
      if ((await hashArtifactPath(predecessor.path)) !== predecessor.hash)
        throw new Error('Predecessor machine integrity mismatch');
    } else await verifyMachine(predecessor);
    const machine = await readJson<HostMachine>(join(root, 'host-machine.json'));
    const machinePid = hostPid === process.pid ? machine?.pid : process.pid;
    const machineUrl = hostPid === process.pid ? machine?.url : process.env.GITSPACE_MACHINE_LOCAL_URL;
    if (!machinePid || !machineUrl) throw new Error('Missing running machine retirement endpoint');
    await atomicJson(join(root, 'host-control.json'), { token });
    if (legacyHostEntry)
      await prepareBootstrapMigration({
        bundleRoot: environment.GITSPACE_BUNDLE_ROOT!,
        environmentRoot: root,
        candidatePath: candidate.path,
        initialMachineManifestHash: environment.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH!,
      });
    const runtime = selectionRuntime(candidate);
    const transaction: UpdateTransaction = {
      version: 1,
      pid: process.pid,
      hostPid,
      machinePid,
      predecessor,
      candidate,
      phase: 'prepared',
      checkpoint: join(root, 'checkpoints', `complete-${crypto.randomUUID()}`),
      legacyHostEntry,
      migration: Boolean(legacyHostEntry),
      ...(runtime && existsSync(join(dirname(root), 'runtime-selection.json')) ? { runtimeSelection: { path: runtime } } : {}),
    };
    await atomicJson(join(root, 'machine-update.json'), transaction);
    try {
      // The updater of the release that runs here, not of the one it goes to: up to rc.130 it could end on the way back
      // with nothing running. Which of the two is newer is not known here: a release's record says when the account got it.
      transaction.pid = await detached(join((legacyHostEntry ? candidate : predecessor).path, 'machine-update.js'), {
        ...environment,
        GITSPACE_UPDATE_HOST_URL: hostUrl,
        GITSPACE_CONTROL_TOKEN: token,
        GITSPACE_UPDATE_MACHINE_URL: machineUrl,
        GITSPACE_UPDATE_HANDOFF: '1',
      });
      await atomicJson(join(root, 'machine-update.json'), transaction);
    } catch (error) {
      // The prepared journal is intentionally retained: bootstrap can recover even a spawn/fsync failure.
      throw error;
    }
  } finally {
    release();
  }
}

async function waitDead(pid: number, timeout = 150_000): Promise<void> {
  const deadline = performance.now() + timeout;
  while (alive(pid)) {
    if (performance.now() > deadline) throw new Error(`Process ${pid} did not exit within ${timeout} ms`);
    await Bun.sleep(100);
  }
}
/** Candidate hosts always lead their own process group: killing it reaps every potential database writer. */
function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
/** Settles once a process this one started is known to have ended. Such a process does not keep this one alive, nor does
 * waiting for its event: when the event came late the updater was left with nothing to do and ended, without a word and
 * with no machine running. A timer keeps it alive. */
async function childEnded(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): Promise<void> {
  while (child.exitCode === null && child.signalCode === null) await Bun.sleep(20);
}
async function stopHost(root: string, pid: number, machinePid?: number, failed = false): Promise<void> {
  const machine = await readJson<HostMachine>(join(root, 'host-machine.json'));
  if (machine?.hostPid === pid) machinePid ??= machine.pid;
  if (failed && machine?.hostPid === pid && alive(machine.pid)) {
    await fetch(`${machine.url}/__control/retire`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.GITSPACE_CONTROL_TOKEN}` },
      signal: AbortSignal.timeout(5_000),
    }).catch(() => null);
  }
  if (alive(pid)) process.kill(pid, 'SIGTERM');
  try {
    await waitDead(pid, failed ? 10_000 : 150_000);
    if (machinePid && alive(machinePid)) process.kill(machinePid, 'SIGTERM');
    if (machinePid) await waitDead(machinePid, failed ? 10_000 : 150_000);
    if (failed) killProcessGroup(pid);
  } catch (error) {
    // A host that does not drain in time is already retired: it serves nothing, and keeping it alive would leave the
    // machine offline with no successor allowed to start. Killing it releases what it holds; the update then proceeds.
    console.error(JSON.stringify({ event: 'machine_update_stop_escalated', hostPid: pid, machinePid: machinePid ?? null, reason: error instanceof Error ? error.message : String(error) }));
    killProcessGroup(pid);
    if (machinePid && alive(machinePid)) process.kill(machinePid, 'SIGKILL');
    await waitDead(pid, 10_000);
    if (machinePid) await waitDead(machinePid, 10_000);
  }
  const child = children.get(pid);
  if (child) await childEnded(child);
}
async function snapshot(root: string, checkpoint: string): Promise<void> {
  await mkdir(checkpoint, { recursive: true });
  for (const name of ['gitspace.db', 'deployment.db']) {
    if (!existsSync(join(root, name))) continue;
    const connection = new DeploymentSqliteConnection(join(root, name), { readonly: true, strict: true });
    try {
      connection.run('machine.update.checkpoint', () =>
        connection.database.query('VACUUM INTO ?').run(join(checkpoint, name)),
      );
    } finally {
      connection.close();
    }
  }
  for (const file of [
    'machine-selection.json',
    'frontend-selection.json',
    'frontend-channel.json',
  ]) {
    if (existsSync(join(root, file))) await cp(join(root, file), join(checkpoint, file));
  }
  for (const name of [
    'gitspace.db',
    'deployment.db',
    'machine-selection.json',
    'frontend-selection.json',
    'frontend-channel.json',
  ]) {
    if (!existsSync(join(checkpoint, name))) continue;
    const file = await open(join(checkpoint, name), 'r');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }
  const directory = await open(checkpoint, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
async function restore(root: string, checkpoint: string): Promise<void> {
  for (const file of [
    'gitspace.db',
    'gitspace.db-wal',
    'gitspace.db-shm',
    'deployment.db',
    'deployment.db-wal',
    'deployment.db-shm',
    'machine-selection.json',
    'frontend-selection.json',
    'frontend-channel.json',
  ]) {
    await rm(join(root, file), { force: true });
    if (existsSync(join(checkpoint, file))) await cp(join(checkpoint, file), join(root, file));
  }
}
/** Whether the host `pid` serves `selection`. */
async function serves(root: string, selection: MachineSelection, pid: number): Promise<boolean> {
  const ready = await readJson<{ pid: number; hash: string; url: string }>(join(root, 'host-ready.json'));
  if (ready?.pid !== pid || ready.hash !== selection.hash || !alive(pid)) return false;
  return (await fetch(`${ready.url}/health`, { signal: AbortSignal.timeout(5_000) }).catch(() => null))?.ok === true;
}
async function startHost(
  root: string,
  selection: MachineSelection,
  transaction: UpdateTransaction,
  limits: Pick<typeof UPDATE_LIMITS, 'readyMs' | 'waitMs'>,
  legacy = false,
): Promise<number> {
  if (legacy) {
    if ((await hashArtifactPath(selection.path)) !== selection.hash)
      throw new Error('Predecessor machine integrity mismatch');
  } else await verifyMachine(selection);
  await rm(join(root, 'host-ready.json'), { force: true });
  await rm(join(root, 'host-machine.json'), { force: true });
  await rm(join(root, 'host-waiting.json'), { force: true });
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    GITSPACE_HOST_SELECTION: JSON.stringify(selection),
    GITSPACE_UPDATE_OWNER: String(process.pid),
  };
  delete environment.GITSPACE_UPDATE_HANDOFF;
  delete environment.GITSPACE_HOST_PID;
  delete environment.GITSPACE_HOST_HASH;
  await useSelectionRuntime(selection, environment);
  transaction.successorPid = await detached(
    legacy ? transaction.legacyHostEntry! : join(selection.path, 'host-runtime.js'),
    environment,
    selection.bun,
  );
  await atomicJson(join(root, 'machine-update.json'), transaction);
  const pid = transaction.successorPid;
  const started = performance.now();
  let deadline = started + limits.readyMs, waitedAt: string | null = null;
  while (alive(pid)) {
    if (legacy) {
      const machine = await readJson<HostMachine>(join(root, 'host-machine.json'));
      if (machine?.hostPid === pid && machine.hash === selection.hash
        && (await fetch(`${machine.url}/health`, { signal: AbortSignal.timeout(5_000) }).catch(() => null))?.ok) return pid;
    } else if (await serves(root, selection, pid)) return pid;
    const waiting = hostWaitingSchema.nullable().catch(null).parse(await readJson(join(root, 'host-waiting.json')));
    if (waiting?.pid === pid && waiting.at !== waitedAt && performance.now() - started < limits.waitMs) {
      waitedAt = waiting.at;
      deadline = performance.now() + limits.readyMs;
    }
    if (performance.now() > deadline) break;
    await Bun.sleep(100);
  }
  throw new Error('Complete successor host failed readiness');
}

/** The updater's own record in machine.log. On 2026-11-02 an updater ended while its candidate failed readiness, before
 * its rollback, and left nothing saying how: each phase it enters and any signal it receives are logged. */
function updateEvent(stage: string, detail: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ event: 'machine_update', at: new Date().toISOString(), pid: process.pid, stage, ...detail }));
}

/** `readyMs`: how long a release may take to start. `waitMs`: how long it may wait for the account besides, before the
 * machine goes back. `againMs`: before the predecessor is started again, twice as long each time. */
const UPDATE_LIMITS = { readyMs: 150_000, waitMs: 15 * 60_000, againMs: 1_000 };

export async function runMachineUpdate(limits = UPDATE_LIMITS): Promise<void> {
  const root = process.env.GITSPACE_ENVIRONMENT_ROOT!;
  const path = join(root, 'machine-update.json');
  if (process.env.GITSPACE_UPDATE_HANDOFF === '1') {
    const deadline = performance.now() + 30_000;
    while ((await readJson<UpdateTransaction>(path))?.pid !== process.pid) {
      if (performance.now() > deadline) throw new Error('Updater handoff was not durably acknowledged');
      await Bun.sleep(50);
    }
  }
  let release: (() => void) | undefined;
  const lockDeadline = performance.now() + 30_000;
  while (!release) {
    try {
      release = acquireMachineLock(root, 'update');
    } catch (error) {
      if (performance.now() > lockDeadline) throw error;
      await Bun.sleep(50);
    }
  }
  try {
    const transaction = await readJson<UpdateTransaction>(path);
    if (!transaction) return;
    if (transaction.pid !== process.pid && await isMachineProcess(root, transaction.pid))
      throw new Error('An updater still owns the transaction');
    await verifyMachine(transaction.candidate);
    updateEvent('begin', { phase: transaction.phase, candidate: transaction.candidate.releaseSha, predecessor: transaction.predecessor.releaseSha });
    transaction.pid = process.pid;
    await atomicJson(path, transaction);
    const migration = transaction.migration
      ? await prepareBootstrapMigration({
          bundleRoot: process.env.GITSPACE_BUNDLE_ROOT!,
          environmentRoot: root,
          candidatePath: transaction.candidate.path,
          initialMachineManifestHash: process.env.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH!,
        })
      : null;
    let startingCandidate = false;
    try {
      // The updater before this one ended after the host it started came to serve.
      const started = transaction.phase === 'starting' && transaction.successorPid !== undefined && await serves(root, transaction.candidate, transaction.successorPid);
      if (transaction.phase === 'prepared') {
        await syncSelection(transaction.candidate);
        if (!transaction.stopRequested && alive(transaction.machinePid)) {
          const machine = await readJson<HostMachine>(join(root, 'host-machine.json'));
          const url = process.env.GITSPACE_UPDATE_MACHINE_URL ?? machine?.url;
          if (!url) throw new Error('Missing machine retirement endpoint');
          const response = await fetch(`${url}/__control/retire`, {
            method: 'POST',
            headers: { authorization: `Bearer ${process.env.GITSPACE_CONTROL_TOKEN}` },
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok || ((await response.json()) as { stopMode?: string }).stopMode !== 'replace')
            throw new Error('Machine did not acknowledge retained ownership');
        }
        transaction.stopRequested = true;
        await atomicJson(path, transaction);
        await stopHost(root, transaction.hostPid, transaction.machinePid);
        transaction.phase = 'stopped';
        await atomicJson(path, transaction);
        updateEvent('stopped');
      }
      if (transaction.phase === 'stopped') {
        await rm(transaction.checkpoint, { recursive: true, force: true });
        await snapshot(root, transaction.checkpoint);
        transaction.checkpointComplete = true;
        transaction.phase = 'checkpointed';
        await atomicJson(path, transaction);
        updateEvent('checkpointed');
      }
      if ((transaction.phase === 'starting' && !started) || transaction.phase === 'rollback')
        throw new Error(transaction.error ?? 'The update was cut short while the release started');
      if (transaction.phase !== 'committed') {
        if (!started) {
          transaction.phase = 'starting';
          await atomicJson(path, transaction);
          await atomicJson(join(root, 'machine-selection.json'), transaction.candidate);
          updateEvent('starting');
          startingCandidate = true;
          await startHost(root, transaction.candidate, transaction, limits);
        }
        await atomicJson(join(root, 'host-selection.json'), transaction.candidate);
        await migration?.commit();
        transaction.phase = 'committed';
        await atomicJson(path, transaction);
        updateEvent('committed');
      }
      // The computer's next `gitspace machine start` runs the committed candidate's runtime, on its Bun; a recovered
      // commit writes it too. Before the commit is durable it names the predecessor's, which a rollback keeps.
      if (transaction.phase === 'committed' && transaction.runtimeSelection) await atomicJson(join(dirname(root), 'runtime-selection.json'), transaction.runtimeSelection);
      if (transaction.phase === 'committed' && (!transaction.successorPid || !alive(transaction.successorPid))) {
        startingCandidate = true;
        await startHost(root, transaction.candidate, transaction, limits);
      }
      // What an earlier update counted is over.
      await rm(join(root, UPDATE_FAILURE), { force: true });
    } catch (error) {
      transaction.error = String(error);
      updateEvent('failed', { phase: transaction.phase, error: transaction.error });
      // Retirement failure must never turn a still-running predecessor into a second writer.
      if (transaction.phase === 'prepared' && !transaction.stopRequested) {
        await migration?.rollback();
        // The machine runs on as it was: nothing of the release was tried.
        await atomicJson(join(root, UPDATE_FAILURE), await countedFailure(root, transaction.candidate, String(error)));
        await rm(path, { force: true });
        return;
      }
      if (transaction.phase === 'prepared' && (alive(transaction.hostPid) || alive(transaction.machinePid)))
        throw error;
      const goingBack = transaction.phase === 'rollback';
      const waiting = hostWaitingSchema.nullable().catch(null).parse(await readJson(join(root, 'host-waiting.json')));
      const waitedFor = waiting !== null && waiting.pid === transaction.successorPid ? waiting.why : null;
      const { candidate } = transaction;
      const recorded = await updateFailure(root);
      // An interrupted way back recorded the failure already. Only a release that was started and did not come up failed
      // by itself.
      const failure: MachineUpdateFailure = goingBack && recorded?.hash === candidate.hash ? recorded
        : waitedFor !== null ? await countedFailure(root, candidate, `GitSpace did not answer while the release started: ${waitedFor}`)
          : startingCandidate ? { sha: candidate.releaseSha, hash: candidate.hash, error: String(error), at: new Date().toISOString() }
            : await countedFailure(root, candidate, String(error));
      transaction.phase = 'rollback';
      updateEvent('rollback');
      // Nothing else brings this machine back, so the way back is repeated until the predecessor runs.
      for (let againInMs = limits.againMs; ; againInMs = Math.min(againInMs * 2, 60_000)) {
        try {
          // The updater before this one gave up, or ended, before the predecessor it started came to serve.
          if (transaction.successorPid && await serves(root, transaction.predecessor, transaction.successorPid)) break;
          if (transaction.successorPid) await stopHost(root, transaction.successorPid, undefined, true);
          await atomicJson(path, transaction);
          if (transaction.checkpointComplete) await restore(root, transaction.checkpoint);
          await migration?.rollback();
          if (transaction.legacyHostEntry) await rm(join(root, 'host-selection.json'), { force: true });
          else await atomicJson(join(root, 'host-selection.json'), transaction.predecessor);
          await atomicJson(join(root, UPDATE_FAILURE), failure);
          await startHost(root, transaction.predecessor, transaction, { readyMs: limits.readyMs, waitMs: Infinity }, Boolean(transaction.legacyHostEntry));
          break;
        } catch (again) {
          updateEvent('rollback-again', { error: String(again), againInMs });
          await Bun.sleep(againInMs);
        }
      }
      updateEvent('rolled-back');
    }
    await rm(path, { force: true });
    await rm(transaction.checkpoint, { recursive: true, force: true });
  } finally {
    release();
  }
}
// No top-level await: the machine bundle that imports this module is CommonJS so that it can carry bytecode. A failed
// update ends the process, as an awaited one did.
if (import.meta.main && process.argv[2] === MACHINE_ASSEMBLY_COMMAND) {
  // A machine moving to its release's Bun runs this on that Bun: the generation's bytecode is compiled for the Bun that
  // runs the compiler. The last line of output is the generation's digests.
  const [inputs, output] = process.argv.slice(3);
  if (!inputs || !output) throw new Error(`Usage: machine-update.js ${MACHINE_ASSEMBLY_COMMAND} <inputs> <output>`);
  assembleMachineGenerationFrom(inputs, output).then((built) => console.log(JSON.stringify(built)), (error: unknown) => {
    console.error(error);
    process.exit(1);
  });
} else if (import.meta.main) {
  for (const [signal, code] of [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]] satisfies Array<[NodeJS.Signals, number]>) {
    process.on(signal, () => { updateEvent('signal', { signal }); process.exit(code); });
  }
  runMachineUpdate().catch((error: unknown) => {
    console.error(error);
    updateEvent('crashed', { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
}
