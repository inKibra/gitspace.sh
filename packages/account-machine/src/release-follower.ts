import { existsSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { hashArtifactPath } from '@gitspace/deployment';
import { currentDistributionPlatform } from '@gitspace/deployment/distribution';
import {
  executableArtifactManifestSchema,
  executableManifestPath,
  IncompatibleExecutable,
  parseExecutableArtifactManifest,
  sha256,
  validateExecutableArtifact,
  validateExecutableCompatibility,
  type ExecutableArtifactManifest,
} from '@gitspace/deployment/manifest';
import {
  assembledGenerationSchema, assembleMachineGeneration, installPinnedBun, MACHINE_ASSEMBLY_COMMAND, machineRuntimeHostEntry, requireNativeFloor, writeAssemblyInputs,
} from '@gitspace/deployment/machine-assembly';
import { nativeMirrorKey, portableFileKey, portableManifestSchema, type MachineNativeFile, type PortableManifest } from '@gitspace/protocol/machine-release';
import { verifyNativeFile } from '../../deployment/src/native-runtime.js';
import type { MachineDeploymentStatus, ReleaseArtifact, ReleaseRecord } from '@gitspace/protocol';
import { MACHINE_EXECUTION_PROTOCOL_VERSION, machineNativePlatformSchema, UPDATE_HOLD_LIMIT_MS, type MachineExecutionAdmission, type machineProtocolInputSchema } from '@gitspace/protocol/deployment';
import { reportedMachineFeatures } from './command-sandbox.js';
import { z } from 'zod';
import { environmentLaunchResponseSchema, environmentStatusSchema, type EnvironmentLaunchRequest, type EnvironmentStatus } from './replacement-environment.js';
import { accountUnanswered } from './cloud-space-authority.js';
import { machineUpdateFailureSchema, machineUpdatePending, readJson, requestMachineUpdate } from './machine-update.js';
import type { MachineSelection } from './machine-update.js';
import { FRONTEND_TRANSFER_CONCURRENCY, forEachConcurrent, frontendManifestSchema, releaseObjectKeys } from './release-objects.js';
import { coalesced } from './coalesced.js';
import { gitWorktreeClock, type GitWorktreeClock } from './git-worktree-watch.js';
import { followReleaseClient } from './release-client.js';

/**
 * Convergence on the tenant's desired release. Executables are authenticated
 * complete trees. Machine/frontend replacement belongs to the stable host.
 */


export interface ReleaseFollowerAuthority {
  deploymentStatus(): Promise<MachineDeploymentStatus>;
  reportMachineApplied(input: { sha: string; target: 'machine'; generation: string; status: 'applied' | 'failed'; error?: string }): Promise<ReleaseRecord>;
  reportMachineChannelApplied(input: { target: 'machine'; generation: string }): Promise<void>;
  machineProtocol(input: z.input<typeof machineProtocolInputSchema>): Promise<MachineExecutionAdmission>;
}

export interface ReleaseBlobReader {
  get(key: string, expectedHash?: string): Promise<Uint8Array | null>;
}

export interface ReleaseFollowerOptions {
  authority: ReleaseFollowerAuthority;
  blobs: ReleaseBlobReader;
  machineId: string;
  environmentRoot: string;
  /** `GITSPACE_HOST_URL`; without a host this generation cannot swap and only reports. */
  hostUrl: string | null;
  controlToken: string | null;
  /** Machine identity inherited from the stable replacement host. */
  runningMachineSha: string | null;
  /** `GITSPACE_GENERATION_HASH`. */
  generation: string | null;
  onError?: (error: unknown) => void;
  /** Work a machine update would cut short; the update waits for it to end, for `UPDATE_HOLD_LIMIT_MS` at most. */
  longOperations?: LongOperations;
  /** Arms the end of an update's hold and the repeat of an unanswered pass; tests pass a manual one. */
  clock?: GitWorktreeClock;
  /** The updater entry of the running generation (`machine-update.js`), which assembles a release for another Bun when
   * run on that Bun (`MACHINE_ASSEMBLY_COMMAND`). Without it this machine takes only releases for its own Bun. */
  assembler?: string;
  /** The Bun this machine runs on; `Bun.version` unless a test names another. */
  bunVersion?: string;
}

/** A machine generation ready to launch: its path, tree hash, and the Bun to run it on when it is not the host's. */
interface MachineCandidate { path: string; hash: ExecutableArtifactManifest['treeHash']; bun?: string }

/** How often in a row a release may fail for a reason that says nothing about it before that is reported as its failure. */
const UNANSWERED_UPDATES = 3;
/** The wait before a pass the account did not answer is repeated; twice as long each time, a minute at most. */
const AGAIN_MS = 2_000;
/** How long versions of workspaces wait for this machine's own update. */
const UPDATE_FIRST_MS = 2 * 60_000;

/** Work that runs for minutes or hours and that stopping this machine process would cut short: a project copy, a
 * checkout being attached. */
export interface LongOperations {
  /** What runs now, one line each; empty when nothing does. */
  running(): string[];
  /** Settles once nothing runs, work started meanwhile included. */
  idle(): Promise<void>;
}

function containedPath(root: string, relativePath: string): string {
  const candidate = resolve(root, relativePath);
  if (!candidate.startsWith(`${resolve(root)}${sep}`)) throw new Error(`Release file path ${relativePath} escapes its tree`);
  return candidate;
}

export class ReleaseFollower {
  private stopped = false;
  private readonly reportedFailures = new Set<string>();
  private reportedMachine = false;
  private clientFollowed = false;
  private waitingForIdle = false;
  /** The update waiting for long operations: its release, since when, and whether its hold limit has passed. */
  private hold: { sha: string | null; since: string; expired: boolean; cancel: () => void } | null = null;
  private cancelAgain = () => {};
  private againInMs = AGAIN_MS;
  /** While it stands, whether this machine should run another release is being found out, or that release taken. */
  private first: { over: PromiseWithResolvers<void>; cancel: () => void } | null = null;
  /** The pass gave the host an update, which stops this process or is reported as failed by a later pass. */
  private handedOver = false;
  private readonly pass = coalesced(async () => {
    this.cancelAgain();
    // A connection made during this pass waits for the next one: this one's status can be older.
    const { first } = this;
    this.handedOver = false;
    try {
      await this.converge();
      this.againInMs = AGAIN_MS;
      if (this.first === first && !this.handedOver) this.goOn();
    } catch (error) {
      this.options.onError?.(error);
      if (this.stopped || !accountUnanswered(error)) {
        this.goOn();
        return;
      }
      this.cancelAgain = (this.options.clock ?? gitWorktreeClock).schedule(this.againInMs, () => { void this.nudge(); });
      this.againInMs = Math.min(this.againInMs * 2, 60_000);
    }
  });

  constructor(private readonly options: ReleaseFollowerOptions) {}

  /** Report only committed machine generations. Nothing polls: startup, every relay connection and every release
   * notice nudge one pass, and one the account did not answer is repeated. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.nudge();
  }

  stop(): void {
    this.stopped = true;
    this.cancelAgain();
    this.endHold();
    this.first?.cancel();
  }

  /** One convergence pass now, or one more after the pass in flight, which may have read an older status. */
  nudge(): Promise<void> {
    return this.pass();
  }

  /** This machine may have slept through a release: versions of workspaces wait (`upToDate`) until a pass finds nothing
   * to update, or that the update failed or waits for running work, or `UPDATE_FIRST_MS` are over. */
  updateFirst(): void {
    if (this.first || this.stopped) return;
    this.first = { over: Promise.withResolvers<void>(), cancel: (this.options.clock ?? gitWorktreeClock).schedule(UPDATE_FIRST_MS, () => this.goOn()) };
  }

  /** Resolves once this machine installs versions of workspaces by the rules of the release it should run; null when it
   * does. */
  upToDate(): Promise<void> | null {
    return this.first?.over.promise ?? null;
  }

  /** Not once this machine stops: its last seconds are no time to install what an update was awaited for. */
  private goOn(): void {
    if (this.stopped) return;
    this.first?.cancel();
    this.first?.over.resolve();
    this.first = null;
  }

  private async converge(): Promise<void> {
    if (this.stopped) return;
    const reported = this.waiting();
    const protocol = await this.reportProtocol(reported);
    const status = await this.options.authority.deploymentStatus();
    // The child becomes healthy before its complete host is committed. It must not
    // report success or request another update in that window.
    if (await machineUpdatePending(this.options.environmentRoot)) {
      this.handedOver = true;
      return;
    }
    // A failure the release record already shows for this machine was reported by an earlier start; say it once. One
    // from before the release's latest launch to machines belongs to an earlier launch, which asked to try again.
    const recorded = (sha: string) => status.releases.find((release) => release.sha === sha)?.status.machines[this.options.machineId] === 'failed';
    const current = (sha: string, at: string | undefined) => {
      const launched = status.releases.find((release) => release.sha === sha)?.machineLaunchedAt;
      return !launched || (at !== undefined && at > launched);
    };
    // A launch that cleared this machine's failure lets this process try the release again.
    for (const key of [...this.reportedFailures]) if (!recorded(key.slice('machine:'.length))) this.reportedFailures.delete(key);
    const updateFailure = machineUpdateFailureSchema.nullable().parse(await readJson(join(this.options.environmentRoot, 'machine-update-failure.json')));
    const answered = (updateFailure?.unanswered ?? UNANSWERED_UPDATES) >= UNANSWERED_UPDATES;
    if (updateFailure?.sha && answered && !recorded(updateFailure.sha) && current(updateFailure.sha, updateFailure.at)) await this.reportFailure(updateFailure.sha, 'machine', updateFailure.error);
    if (this.options.hostUrl && this.options.controlToken && this.options.generation
      && process.env.GITSPACE_MACHINE_RUNTIME_PATH && !process.env.GITSPACE_HOST_PID
      && updateFailure?.hash !== this.options.generation) {
      const legacyHost = await this.hostStatus();
      if (legacyHost.machineHash !== this.options.generation || legacyHost.machineReleaseSha !== this.options.runningMachineSha) return;
      if (this.updateWaits(this.options.runningMachineSha)) return;
      // The previous host committed only machine.js; promote the authenticated
      // candidate to a whole-host release without mutating the distribution.
      await requestMachineUpdate({
        version: 1, path: process.env.GITSPACE_MACHINE_RUNTIME_PATH,
        hash: this.options.generation, releaseSha: this.options.runningMachineSha,
      }, this.options.hostUrl, this.options.controlToken);
      return;
    }
    const desired = status.desired;
    const machineRecord = status.releases.find((release) => release.sha === desired.machine);
    const frontendRecord = status.releases.find((release) => release.sha === desired.frontend);
    if (!this.options.hostUrl || !this.options.controlToken) {
      await this.reportMachineApplied();
      return;
    }
    const host = await this.hostStatus();
    await this.reportMachineApplied(host);
    // Once this process's release is committed and reported, the `gitspace` command runs that release's client.
    const running = this.reportedMachine && !this.clientFollowed ? status.releases.find((release) => release.sha === this.options.runningMachineSha) : undefined;
    if (running) {
      this.clientFollowed = true;
      await followReleaseClient(running, this.options.blobs)
        .then((changed) => { if (changed) console.info(JSON.stringify({ event: 'release_client_followed', sha: running.sha })); })
        .catch((error: unknown) => console.error(JSON.stringify({ event: 'release_client_follow_failed', sha: running.sha, message: error instanceof Error ? error.message : String(error) })));
    }
    if (desired.machine !== null && host.lastLaunch?.sha === desired.machine && host.lastLaunch.target === 'machine' && host.lastLaunch.status === 'failed' && !recorded(desired.machine) && current(desired.machine, host.lastLaunch.at)) {
      await this.reportFailure(desired.machine, 'machine', host.lastLaunch.error ?? 'Host rolled the release back');
    }
    if (desired.frontend === null && host.frontendReleaseSha !== null) await this.launchChannel('frontend');
    if (desired.machine === null && (host.machineReleaseSha !== null || protocol.state === 'updating')) await this.launchChannel('machine');
    const wantsMachine = machineRecord && (machineRecord.artifacts.machine || machineRecord.artifacts.portable)
      && machineRecord.status.machines[this.options.machineId] !== 'failed'
      && !this.reportedFailures.has(`machine:${machineRecord.sha}`)
      && machineRecord.sha !== this.options.runningMachineSha && host.machineReleaseSha !== machineRecord.sha;
    const wantsFrontend = frontendRecord?.artifacts.frontend
      && host.frontendReleaseSha !== frontendRecord.sha && host.frontendHash !== frontendRecord.artifacts.frontend.hash;
    if (wantsFrontend && frontendRecord?.artifacts.frontend) await this.launchFrontend(frontendRecord, frontendRecord.artifacts.frontend);
    if (wantsMachine && machineRecord) {
      let waits = false;
      try {
        const { path, hash, bun } = await this.machineGeneration(machineRecord);
        waits = this.updateWaits(machineRecord.sha);
        if (!waits) {
          await this.launch(machineRecord.sha, 'machine', {
            entrypoint: 'machine-daemon', target: 'machine', applies: ['machine'], path, hash, sha: machineRecord.sha, ...(bun ? { bun } : {}),
          });
        }
      } catch (error) {
        // A release the account did not send says nothing about itself: the pass is repeated.
        if (!accountUnanswered(error)) await this.reportFailure(machineRecord.sha, 'machine', error instanceof Error ? error.message : String(error));
        throw error;
      }
      // This pass's report was sent before the wait began.
      if (waits && reported?.sha !== machineRecord.sha) await this.reportProtocol(this.waiting());
    }
  }

  /** What this machine runs and offers, and the update it holds back; the account shows the wait until a later report
   * leaves it out. */
  private reportProtocol(waiting: { sha: string; since: string } | undefined): Promise<MachineExecutionAdmission> {
    return this.options.authority.machineProtocol({
      version: MACHINE_EXECUTION_PROTOCOL_VERSION,
      platform: machineNativePlatformSchema.parse(`${process.platform}-${process.arch}`),
      features: reportedMachineFeatures(),
      blocker: !this.options.hostUrl || !this.options.controlToken ? 'This machine has no replacement host. Restart it using the installed GitSpace launcher to enable automatic updates.' : null,
      ...(waiting ? { waiting } : {}),
    });
  }

  /** The update still held back: none once its work ended or its limit passed, when this pass starts it. */
  private waiting(): { sha: string; since: string } | undefined {
    const hold = this.hold;
    if (!hold || hold.sha === null || hold.expired || !this.options.longOperations?.running().length) return undefined;
    return { sha: hold.sha, since: hold.since };
  }

  /** A machine update stops this process, which would cut long operations short: while one runs the update waits, and
   * the pass after the last one ends starts it, or the pass once it has waited `UPDATE_HOLD_LIMIT_MS`. */
  private updateWaits(sha: string | null): boolean {
    const operations = this.options.longOperations;
    const running = operations?.running() ?? [];
    if (!operations || running.length === 0) {
      this.endHold();
      return false;
    }
    if (this.hold?.sha === sha && this.hold.expired) {
      console.warn(JSON.stringify({ event: 'machine_update_wait_expired', sha, limitMs: UPDATE_HOLD_LIMIT_MS, operations: running }));
      this.endHold();
      return false;
    }
    console.info(JSON.stringify({ event: 'machine_update_waiting', sha, operations: running }));
    if (this.hold?.sha !== sha) {
      this.endHold();
      const hold = { sha, since: new Date().toISOString(), expired: false, cancel: () => {} };
      hold.cancel = (this.options.clock ?? gitWorktreeClock).schedule(UPDATE_HOLD_LIMIT_MS, () => {
        hold.expired = true;
        void this.nudge();
      });
      this.hold = hold;
    }
    if (!this.waitingForIdle) {
      this.waitingForIdle = true;
      void operations.idle().then(() => {
        this.waitingForIdle = false;
        return this.nudge();
      });
    }
    return true;
  }

  private endHold(): void {
    this.hold?.cancel();
    this.hold = null;
  }

  private async reportMachineApplied(host?: EnvironmentStatus): Promise<void> {
    const { runningMachineSha, generation } = this.options;
    if (!generation || this.reportedMachine) return;
    if (host && (host.machineHash !== generation || host.machineReleaseSha !== runningMachineSha)) return;
    if (host) {
      const committedHost = await readJson<MachineSelection>(join(this.options.environmentRoot, 'host-selection.json'));
      if (process.env.GITSPACE_HOST_HASH !== generation || committedHost?.hash !== generation || committedHost.releaseSha !== runningMachineSha) return;
    }
    if (runningMachineSha === null) await this.options.authority.reportMachineChannelApplied({ target: 'machine', generation });
    else await this.options.authority.reportMachineApplied({ sha: runningMachineSha, target: 'machine', generation, status: 'applied' });
    this.reportedMachine = true;
  }

  /** This machine's generation of `record`: the release's built one when it was built for this platform and Bun, else
   * one this machine builds from the release's portable files (`assembleMachineGeneration`). */
  private async machineGeneration(record: ReleaseRecord): Promise<MachineCandidate> {
    const built = record.artifacts.machine;
    let unfit = 'The release has no machine generation';
    if (built) {
      const bytes = await this.options.blobs.get(built.key, built.hash);
      if (!bytes) throw new Error(`Executable manifest ${built.key} is missing`);
      try {
        validateExecutableCompatibility(parseExecutableArtifactManifest(bytes, { target: 'machine', manifestHash: built.hash, size: built.size }));
        const { path, manifest } = await this.downloadExecutable(built, 'machine', bytes);
        return { path, hash: manifest.treeHash };
      } catch (error) {
        if (!(error instanceof IncompatibleExecutable)) throw error;
        unfit = error.message;
      }
    }
    const artifact = record.artifacts.portable;
    if (!artifact) throw new Error(unfit);
    const bytes = await this.options.blobs.get(artifact.key, artifact.hash);
    if (!bytes) throw new Error(`Portable release manifest ${artifact.key} is missing`);
    const portable = portableManifestSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
    if (portable.bunVersion !== (this.options.bunVersion ?? Bun.version)) return this.assembleRuntime(record.sha, artifact, portable);
    return this.assemblePortable(artifact, portable);
  }

  /** The release's machine files and this platform's pinned tools, read from the account (each checked against its
   * digest by the blob store). */
  private portableInputs(artifact: ReleaseArtifact) {
    return {
      file: async (file: { path: string; sha256: string }) => {
        const content = await this.options.blobs.get(portableFileKey(artifact.key, file.path), `sha256:${file.sha256}`);
        if (!content) throw new Error(`Portable file ${file.path} is missing`);
        return content;
      },
      archive: async (pin: Pick<MachineNativeFile, 'sha256' | 'url'>) => {
        const content = await this.options.blobs.get(nativeMirrorKey(pin.sha256), `sha256:${pin.sha256}`);
        if (!content) throw new Error(`The account holds no copy of ${pin.url}`);
        return content;
      },
    };
  }

  /** Builds this machine's generation from a portable release for its own Bun, once per release, Bun and platform. */
  private async assemblePortable(artifact: ReleaseArtifact, portable: PortableManifest): Promise<MachineCandidate> {
    const candidate = join(this.options.environmentRoot, 'candidates', `machine-portable-${artifact.hash.slice(7)}-${process.platform}-${process.arch}-${Bun.version}`);
    const recorded = await readFile(executableManifestPath(candidate)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (recorded) {
      const manifest = parseExecutableArtifactManifest(recorded, { target: 'machine', manifestHash: sha256(recorded), size: recorded.byteLength });
      return { path: candidate, hash: (await validateExecutableArtifact(candidate, { target: 'machine', hash: manifest.treeHash, manifestHash: sha256(recorded) })).treeHash };
    }
    const staging = `${candidate}.assemble-${crypto.randomUUID()}`;
    await mkdir(staging, { recursive: true });
    const read = this.portableInputs(artifact);
    try {
      const built = await assembleMachineGeneration({
        manifest: portable, output: staging, file: read.file,
        archive: async pin => new Response((await read.archive(pin)).slice()),
      });
      await validateExecutableArtifact(staging, { target: 'machine', hash: built.manifest.treeHash, manifestHash: built.manifestHash });
      await rename(executableManifestPath(staging), executableManifestPath(candidate));
      await rename(staging, candidate);
      return { path: candidate, hash: built.manifest.treeHash };
    } finally {
      await rm(staging, { recursive: true, force: true });
      await rm(executableManifestPath(staging), { force: true });
    }
  }

  /**
   * A release for another Bun than this machine's: a machine runtime in `gitspace machine setup`'s layout, built once
   * per release, platform and Bun at `<config>/runtimes/<sha>-<platform>-<bun>` (the config directory holds the
   * environment root): `bin/bun`, the release's pinned Bun for this platform from the account's copy, checked against
   * its pin and its OS floor; `machine/`, the generation assembled and compiled by that Bun (this generation's updater
   * run on it, `MACHINE_ASSEMBLY_COMMAND`); and `host.js`. The host starts the generation on `bin/bun`.
   */
  private async assembleRuntime(sha: string, artifact: ReleaseArtifact, portable: PortableManifest): Promise<MachineCandidate> {
    const platform = currentDistributionPlatform();
    const pin = portable.natives[platform].bun;
    requireNativeFloor('Bun', pin);
    const root = join(dirname(this.options.environmentRoot), 'runtimes', `${sha}-${platform}-${portable.bunVersion}`);
    const bun = join(root, 'bin', 'bun');
    const machine = join(root, 'machine');
    if (existsSync(join(root, 'host.js'))) {
      // Runtimes are immutable once renamed into place; this one is checked as it was built.
      await verifyNativeFile(bun, pin.executable);
      const manifest = executableArtifactManifestSchema.parse(JSON.parse(await readFile(executableManifestPath(machine), 'utf8')));
      if (await hashArtifactPath(machine) !== manifest.treeHash) throw new Error(`Machine runtime ${root} does not match its manifest`);
      return { path: machine, hash: manifest.treeHash, bun };
    }
    const assembler = this.options.assembler;
    if (!assembler) throw new Error(`This release runs on Bun ${portable.bunVersion}; this machine runs Bun ${this.options.bunVersion ?? Bun.version} and cannot build a generation for another Bun`);
    const staging = `${root}.staging-${crypto.randomUUID()}`;
    const read = this.portableInputs(artifact);
    await mkdir(staging, { recursive: true });
    try {
      await installPinnedBun(pin, await read.archive(pin), join(staging, 'bin', 'bun'));
      const inputs = join(staging, '.inputs');
      await writeAssemblyInputs(inputs, portable, read);
      await mkdir(join(staging, 'machine'));
      const child = Bun.spawn([join(staging, 'bin', 'bun'), assembler, MACHINE_ASSEMBLY_COMMAND, inputs, join(staging, 'machine')], { env: process.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(`Bun ${portable.bunVersion} could not build this machine's generation (exit ${code}): ${(stderr || stdout).trim().slice(-2_000)}`);
      const built = assembledGenerationSchema.parse(JSON.parse(stdout.trim().split('\n').at(-1) ?? ''));
      if (sha256(await readFile(executableManifestPath(join(staging, 'machine')))) !== built.manifestHash) throw new Error('The assembled generation\'s manifest differs from the one its assembly reported');
      if (await hashArtifactPath(join(staging, 'machine')) !== built.treeHash) throw new Error('The assembled generation differs from its manifest');
      await rm(inputs, { recursive: true, force: true });
      await writeFile(join(staging, 'host.js'), machineRuntimeHostEntry(built.manifestHash));
      await rename(staging, root);
      return { path: machine, hash: built.treeHash, bun };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** Downloads the generation `bytes` (its manifest, fetched as `artifact`) names. */
  private async downloadExecutable(
    artifact: ReleaseArtifact,
    target: 'machine',
    bytes: Uint8Array,
  ): Promise<{ path: string; manifest: ExecutableArtifactManifest }> {
    const manifest = parseExecutableArtifactManifest(bytes, { target, manifestHash: artifact.hash, size: artifact.size });
    const expected = { target, hash: manifest.treeHash, manifestHash: artifact.hash };
    const candidate = join(this.options.environmentRoot, 'candidates', `${target}-${artifact.hash.slice(7)}`);
    const existing = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    // Existing candidates may still have active children: never overwrite or remove them.
    if (existing) return { path: candidate, manifest: await validateExecutableArtifact(candidate, expected) };
    const staging = `${candidate}.download-${crypto.randomUUID()}`;
    await mkdir(staging, { recursive: true });
    try {
      for (const file of manifest.files) {
        const chunks = file.chunks;
        const destination = containedPath(staging, file.path);
        await mkdir(dirname(destination), { recursive: true });
        const handle = await open(destination, 'wx');
        try {
          for (const chunk of chunks) {
            const content = await this.options.blobs.get(chunk.key, chunk.hash);
            if (!content) throw new Error(`Executable chunk for ${file.path} is missing`);
            if (content.byteLength !== chunk.size || sha256(content) !== chunk.hash) throw new Error(`Executable file integrity mismatch: ${file.path}`);
            await handle.writeFile(content);
          }
          await handle.chmod(file.mode);
        } finally {
          await handle.close();
        }
      }
      await writeFile(executableManifestPath(staging), bytes);
      await validateExecutableArtifact(staging, expected);
      await rename(executableManifestPath(staging), executableManifestPath(candidate));
      await rename(staging, candidate);
      return { path: candidate, manifest };
    } finally {
      await rm(staging, { recursive: true, force: true });
      await rm(executableManifestPath(staging), { force: true });
    }
  }

  private async launchFrontend(record: ReleaseRecord, artifact: ReleaseArtifact): Promise<void> {
    const keys = releaseObjectKeys(record.sha);
    const candidate = join(this.options.environmentRoot, 'candidates', `frontend-${record.sha}`);
    await rm(candidate, { recursive: true, force: true });
    await mkdir(candidate, { recursive: true });
    const manifestBytes = await this.options.blobs.get(keys.frontendManifest);
    if (!manifestBytes) throw new Error(`Release ${record.sha} frontend manifest is missing`);
    const manifest = frontendManifestSchema.parse(JSON.parse(new TextDecoder().decode(manifestBytes)));
    await forEachConcurrent(manifest.files, FRONTEND_TRANSFER_CONCURRENCY, async (file) => {
      const bytes = await this.options.blobs.get(`${artifact.key}/${file.path}`, file.hash);
      if (!bytes) throw new Error(`Release ${record.sha} frontend file ${file.path} is missing`);
      const target = containedPath(candidate, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
    });
    const hash = await hashArtifactPath(candidate);
    if (hash !== artifact.hash) throw new Error(`Release ${record.sha} frontend tree hashed ${hash}, expected ${artifact.hash}`);
    await this.launch(record.sha, 'frontend', { entrypoint: 'frontend', target: 'frontend', applies: ['frontend'], path: candidate, hash, sha: record.sha });
  }

  private async launchChannel(target: 'machine' | 'frontend'): Promise<void> {
    const response = await fetch(`${this.options.hostUrl}/__environment/channel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.options.controlToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ target }),
    });
    const outcome = environmentLaunchResponseSchema.parse(await response.json());
    if (!response.ok || outcome.status === 'failed') throw new Error(`Channel ${target} activation failed: ${outcome.error ?? response.status}`);
  }

  private async launch(sha: string, target: 'machine' | 'frontend', input: EnvironmentLaunchRequest): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`${this.options.hostUrl}/__environment/launch`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.options.controlToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
    } catch (error) {
      // A machine swap retires this process mid-request; the successor reports the outcome.
      console.log(`[gitspace-deploy] host did not answer the ${input.entrypoint} launch: ${error instanceof Error ? error.message : String(error)}`);
      if (target === 'machine') this.handedOver = true;
      return;
    }
    const outcome = environmentLaunchResponseSchema.safeParse(await response.json());
    if (!outcome.success) throw new Error(`Host launch answered ${response.status} without a launch result`);
    if (outcome.data.status === 'failed') {
      if (target === 'machine') await this.reportFailure(sha, target, outcome.data.error ?? 'Host rolled the release back');
      else throw new Error(`Frontend release ${sha} failed: ${outcome.data.error ?? 'unknown'}`);
    } else if (target === 'machine') this.handedOver = true;
  }

  private async reportFailure(sha: string, target: 'machine', error: string): Promise<void> {
    const key = `${target}:${sha}`;
    if (this.reportedFailures.has(key)) return;
    const generation = this.options.generation;
    console.error(`[gitspace-deploy] ${target} on ${this.options.machineId} failed release ${sha}: ${error}`);
    await this.options.authority.reportMachineApplied({ sha, target, generation: generation ?? 'unknown', status: 'failed', error });
    this.reportedFailures.add(key);
  }

  private async hostStatus(): Promise<EnvironmentStatus> {
    const response = await fetch(`${this.options.hostUrl}/__environment/status`, {
      headers: { authorization: `Bearer ${this.options.controlToken}` },
    });
    if (!response.ok) throw new Error(`Host status answered ${response.status}`);
    return environmentStatusSchema.parse(await response.json());
  }
}
