import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { hashArtifactPath } from '@gitspace/deployment';
import {
  executableManifestPath,
  IncompatibleExecutable,
  parseExecutableArtifactManifest,
  sha256,
  validateExecutableArtifact,
  validateExecutableCompatibility,
  type ExecutableArtifactManifest,
} from '@gitspace/deployment/manifest';
import { assembleMachineGeneration } from '@gitspace/deployment/machine-assembly';
import { nativeMirrorKey, portableFileKey, portableManifestSchema } from '@gitspace/protocol/machine-release';
import type { DeploymentStatus, ReleaseArtifact, ReleaseRecord } from '@gitspace/protocol';
import { MACHINE_EXECUTION_PROTOCOL_VERSION, machineNativePlatformSchema, type MachineExecutionAdmission, type machineProtocolInputSchema } from '@gitspace/protocol/deployment';
import { reportedMachineFeatures } from './command-sandbox.js';
import { z } from 'zod';
import { environmentLaunchResponseSchema, environmentStatusSchema, type EnvironmentLaunchRequest, type EnvironmentStatus } from './replacement-environment.js';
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
  deploymentStatus(): Promise<DeploymentStatus>;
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
  /** Arms the end of an update's hold; tests pass a manual one. */
  clock?: GitWorktreeClock;
}

/** How long a machine update waits for long operations. Busy checkouts can keep some work running at every moment, and
 * a copy or an attach cut short continues in the next process, so past this the update goes ahead. */
export const UPDATE_HOLD_LIMIT_MS = 30 * 60_000;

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
  /** The update waiting for long operations: its release, and whether its hold limit has passed. */
  private hold: { sha: string | null; expired: boolean; cancel: () => void } | null = null;
  private readonly pass = coalesced(() => this.converge().catch((error: unknown) => this.options.onError?.(error)));

  constructor(private readonly options: ReleaseFollowerOptions) {}

  /** Report only committed machine generations. Nothing polls: startup, every relay connection and every release
   * notice nudge one pass. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.nudge();
  }

  stop(): void {
    this.stopped = true;
    this.endHold();
  }

  /** One convergence pass now, or one more after the pass in flight, which may have read an older status. */
  nudge(): Promise<void> {
    return this.pass();
  }

  private async converge(): Promise<void> {
    if (this.stopped) return;
    const protocol = await this.options.authority.machineProtocol({
      version: MACHINE_EXECUTION_PROTOCOL_VERSION,
      platform: machineNativePlatformSchema.parse(`${process.platform}-${process.arch}`),
      features: reportedMachineFeatures(),
      blocker: !this.options.hostUrl || !this.options.controlToken ? 'This machine has no replacement host. Restart it using the installed GitSpace launcher to enable automatic updates.' : null,
    });
    const status = await this.options.authority.deploymentStatus();
    // The child becomes healthy before its complete host is committed. It must not
    // report success or request another update in that window.
    if (await machineUpdatePending(this.options.environmentRoot)) return;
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
    if (updateFailure?.sha && !recorded(updateFailure.sha) && current(updateFailure.sha, updateFailure.at)) await this.reportFailure(updateFailure.sha, 'machine', updateFailure.error);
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
      try {
        const { path, manifest } = await this.machineGeneration(machineRecord);
        if (!this.updateWaits(machineRecord.sha)) {
          await this.launch(machineRecord.sha, 'machine', {
            entrypoint: 'machine-daemon', target: 'machine', applies: ['machine'], path, hash: manifest.treeHash, sha: machineRecord.sha,
          });
        }
      } catch (error) {
        await this.reportFailure(machineRecord.sha, 'machine', error instanceof Error ? error.message : String(error));
        throw error;
      }
    }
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
      const hold = { sha, expired: false, cancel: () => {} };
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
  private async machineGeneration(record: ReleaseRecord): Promise<{ path: string; manifest: ExecutableArtifactManifest }> {
    const built = record.artifacts.machine;
    let unfit = 'The release has no machine generation';
    if (built) {
      const bytes = await this.options.blobs.get(built.key, built.hash);
      if (!bytes) throw new Error(`Executable manifest ${built.key} is missing`);
      try {
        validateExecutableCompatibility(parseExecutableArtifactManifest(bytes, { target: 'machine', manifestHash: built.hash, size: built.size }));
        return await this.downloadExecutable(built, 'machine', bytes);
      } catch (error) {
        if (!(error instanceof IncompatibleExecutable)) throw error;
        unfit = error.message;
      }
    }
    if (!record.artifacts.portable) throw new Error(unfit);
    return this.assemblePortable(record.artifacts.portable);
  }

  /** Builds this machine's generation from a portable release, once per release, Bun and platform. */
  private async assemblePortable(artifact: ReleaseArtifact): Promise<{ path: string; manifest: ExecutableArtifactManifest }> {
    const candidate = join(this.options.environmentRoot, 'candidates', `machine-portable-${artifact.hash.slice(7)}-${process.platform}-${process.arch}-${Bun.version}`);
    const recorded = await readFile(executableManifestPath(candidate)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (recorded) {
      const manifest = parseExecutableArtifactManifest(recorded, { target: 'machine', manifestHash: sha256(recorded), size: recorded.byteLength });
      return { path: candidate, manifest: await validateExecutableArtifact(candidate, { target: 'machine', hash: manifest.treeHash, manifestHash: sha256(recorded) }) };
    }
    const bytes = await this.options.blobs.get(artifact.key, artifact.hash);
    if (!bytes) throw new Error(`Portable release manifest ${artifact.key} is missing`);
    const portable = portableManifestSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
    const staging = `${candidate}.assemble-${crypto.randomUUID()}`;
    await mkdir(staging, { recursive: true });
    try {
      const built = await assembleMachineGeneration({
        manifest: portable, output: staging,
        file: async file => {
          const content = await this.options.blobs.get(portableFileKey(artifact.key, file.path), `sha256:${file.sha256}`);
          if (!content) throw new Error(`Portable file ${file.path} is missing`);
          return content;
        },
        archive: async pin => {
          const content = await this.options.blobs.get(nativeMirrorKey(pin.sha256), `sha256:${pin.sha256}`);
          if (!content) throw new Error(`The account holds no copy of ${pin.url}`);
          return new Response(content.slice());
        },
      });
      await validateExecutableArtifact(staging, { target: 'machine', hash: built.manifest.treeHash, manifestHash: built.manifestHash });
      await rename(executableManifestPath(staging), executableManifestPath(candidate));
      await rename(staging, candidate);
      return { path: candidate, manifest: built.manifest };
    } finally {
      await rm(staging, { recursive: true, force: true });
      await rm(executableManifestPath(staging), { force: true });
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
      return;
    }
    const outcome = environmentLaunchResponseSchema.safeParse(await response.json());
    if (!outcome.success) throw new Error(`Host launch answered ${response.status} without a launch result`);
    if (outcome.data.status === 'failed') {
      if (target === 'machine') await this.reportFailure(sha, target, outcome.data.error ?? 'Host rolled the release back');
      else throw new Error(`Frontend release ${sha} failed: ${outcome.data.error ?? 'unknown'}`);
    }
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
