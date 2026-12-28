import { accountObject } from './account-objects.js';
import {
  canonicalHeadSchema,
  deploymentStatusSchema,
  launchProgressSchema,
  launcherStartedInputSchema,
  type LauncherStartedInput,
  releaseRecordSchema,
  releaseStatusSchema,
  releaseTargetSchema,
  stageReleaseInputSchema,
  tenantDesiredSchema,
  MACHINE_EXECUTION_PROTOCOL_VERSION,
  machineProtocolInputSchema,
  type LaunchProgress,
  type MachineExecutionAdmission,
  type MachineReleaseUpdate,
  type CanonicalHead,
  type DeploymentStatus,
  type ReleaseArtifact,
  type ReleaseRecord,
  type ReleaseStatus,
  type ReleaseTarget,
  type StageReleaseInput,
  type TenantDesired,
  workerStartupWarning,
} from '@gitspace/protocol/deployment';
import { z } from 'zod';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { GITSPACE_SOURCE_REPOSITORY } from '@gitspace/protocol/project-authority';
import { notifyBrowsers } from './live-notices.js';
import { notifyMachines } from './machine-notices.js';
import { publishedFrontendTreeHash, publishedRelease } from './channel.js';
import { deployReleaseWorker, restartObjectsForRelease } from './release-worker.js';
import { accountHost, accountUpgrades, runningWorkerVersion, type WorkerSwap } from './host.js';
import { BudgetedDurableObject, WORKER_VERSION } from './storage-quarantine.js';
import { needsYouChanged } from './needs-you/reader.js';

/** What a machine last reported about itself in `machineProtocol`: its platform and its features. */
export type MachineReport = { platform: string | null; features: string[] };

/** The builder name of a launch the account runs itself (Back to default, a published release): no machine builds it. */
export const ACCOUNT_LAUNCHER = 'account';
const ALL_TARGETS: readonly ReleaseTarget[] = ['worker', 'machine', 'frontend'];
/** How long a machine's read of the status waits for the platform to say that the version answering it runs. */
const OWN_LAUNCH_WAIT_MS = 10_000;
/** Why a launch is refused while another is built or applied. */
export const LAUNCH_RUNNING = 'Another launch is running. Wait until it has ended, or discard it if no computer is building it any more.';

export const launchReleaseInputSchema = z.object({
  sha: z.string().min(1).max(160),
  targets: z.array(releaseTargetSchema).min(1),
});
export type LaunchReleaseInput = z.infer<typeof launchReleaseInputSchema>;

export const machineAppliedInputSchema = z.object({
  sha: z.string().min(1).max(160),
  target: z.literal('machine'),
  generation: z.string().min(1).max(160),
  status: z.enum(['applied', 'failed']),
  error: z.string().max(4_096).optional(),
});
export type MachineAppliedInput = z.infer<typeof machineAppliedInputSchema>;
export const machineChannelAppliedInputSchema = machineAppliedInputSchema.pick({ target: true, generation: true });
export type MachineChannelAppliedInput = z.infer<typeof machineChannelAppliedInputSchema>;

const workerLaunchSchema = z.object({
  sha: z.string(),
  targets: z.array(releaseTargetSchema),
  previous: tenantDesiredSchema.omit({ updatedAt: true }).extend({
    defaultRelease: z.string().nullable(),
    /** What its launch replaced on the release's record: `failures` by machine, with their reasons. */
    workerStatus: releaseStatusSchema, frontendStatus: releaseStatusSchema,
    failures: z.record(z.string(), z.string().nullable()), machineLaunchedAt: z.string().optional(),
  }),
});
type WorkerLaunch = z.infer<typeof workerLaunchSchema>;

/** Whether the Worker a launch replaced was its own: the release launched again already ran. */
function ranBefore({ sha, previous }: WorkerLaunch): boolean {
  return previous.workerStatus === 'applied' && (previous.worker ?? previous.defaultRelease) === sha;
}

export interface WorkerVersion {
  sha: string | null;
  version: string | null;
  /** Startup Cloudflare measured at the upload of the Worker the platform runs; null when it reported none. */
  startupTimeMs: number | null;
}

export interface LaunchResult {
  record: ReleaseRecord;
  desired: TenantDesired;
}

/** Where the active release's frontend tree lives, relative to the user prefix. */
export interface FrontendRelease {
  sha: string;
  keyPrefix: string;
}

interface ReleaseRow extends Record<string, SqlStorageValue> {
  record_json: string;
}

interface DesiredRow extends Record<string, SqlStorageValue> {
  worker_sha: string | null;
  machine_sha: string | null;
  frontend_sha: string | null;
  updated_at: string;
}

interface MachineRow extends Record<string, SqlStorageValue> {
  machine_id: string;
  sha: string | null;
  generation: string | null;
}

/** Thrown by the worker when an operation names a sha that was never staged; the object itself reports null across RPC. */
export class ReleaseNotFoundError extends Error {
  constructor(readonly sha: string) {
    super(`Release ${sha} is not staged`);
    this.name = 'ReleaseNotFoundError';
  }
}

/**
 * Why `release` can't be launched any more, in words, or null. A Worker's Durable Object migrations only go forward: one
 * that lacks a migration of `running`, the release that runs (null when unrecorded), can't run on the storage that
 * migration made. After the inference cutover (`cutover`) neither can one from before inference profiles.
 */
function launchRefusal(release: ReleaseRecord, running: ReleaseRecord | null, cutover: boolean): string | null {
  if (release.worker === null) return null;
  const known = new Set(release.worker.migrations.map(({ tag }) => tag));
  if (running?.worker?.migrations.some(({ tag }) => !known.has(tag))) return 'The team’s storage has changed since this release was built. That can’t be undone, and this release can’t run on it.';
  if (cutover && release.inferenceVersion !== 1) return 'It was built before inference profiles, and can’t read the team’s connections to AI providers.';
  return null;
}

/** Throws when `record` was built without one of `targets`. */
function requireArtifacts(record: ReleaseRecord, targets: readonly ReleaseTarget[]): void {
  for (const target of targets) {
    // Machines follow a release through its portable files when it has no single-platform machine build.
    const missing = target === 'machine' ? record.artifacts.machine === null && !record.artifacts.portable : record.artifacts[target] === null;
    if (missing || (target === 'worker' && record.worker === null)) throw new Error(`Release ${record.sha} has no ${target} artifact`);
  }
}

/** One-time migration to release sources: a record's `workspaceId` becomes a workspace source at the commit its key
 * names (uncommitted count unknown), a platform default becomes a canonical source at its commit, and anything else keeps
 * no source. A latest launch recorded before launch sources is finished history and is dropped. */
function migrateReleaseSources(storage: DurableObjectStorage): void {
  const legacy = z.object({ workspaceId: z.string().nullable() }).passthrough();
  for (const row of storage.sql.exec<{ sha: string; record_json: string }>('SELECT sha, record_json FROM releases').toArray()) {
    const parsed = legacy.safeParse(JSON.parse(row.record_json));
    if (!parsed.success || !('workspaceId' in parsed.data)) continue;
    const { workspaceId, ...record } = parsed.data;
    const defaultCommit = workspaceId === null ? /^Default ([a-f0-9]{40})$/u.exec(String(record.label))?.[1] : undefined;
    const workspaceCommit = workspaceId === null ? undefined : /^[a-f0-9]{40}/u.exec(row.sha)?.[0];
    const source = defaultCommit ? { kind: 'canonical', repository: GITSPACE_SOURCE_REPOSITORY, branch: null, commit: defaultCommit }
      : workspaceId !== null && workspaceCommit ? { kind: 'workspace', workspaceId, commit: workspaceCommit, uncommittedFiles: null } : null;
    storage.sql.exec('UPDATE releases SET record_json = ? WHERE sha = ?', JSON.stringify(releaseRecordSchema.parse({ ...record, source })), row.sha);
  }
  const launch = storage.sql.exec<{ record_json: string }>('SELECT record_json FROM latest_launch WHERE id = 1').toArray()[0];
  if (launch && !launchProgressSchema.safeParse(JSON.parse(launch.record_json)).success) storage.sql.exec('DELETE FROM latest_launch WHERE id = 1');
}

export class TenantReleasesDO extends BudgetedDurableObject {
  /** Ends once the launch of this very version, if one waits, is recorded (`certifyOwnLaunch`). */
  private readonly ownLaunch: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS releases (
        sha TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS release_selection (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        worker_sha TEXT,
        machine_sha TEXT,
        frontend_sha TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS machines (
        machine_id TEXT PRIMARY KEY,
        sha TEXT,
        generation TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS latest_launch (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        machine_id TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS canonical_head (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS default_release (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sha TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deployed_release (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sha TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS announced_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_launch (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sha TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      DROP TABLE IF EXISTS latest_revert;
    `);
    // Selections and machine acknowledgements recorded before the cloud runtime cutover carried an OMP release.
    for (const table of ['release_selection', 'machines']) {
      if (ctx.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some(column => column.name === 'omp_sha')) {
        ctx.storage.sql.exec(`ALTER TABLE ${table} DROP COLUMN omp_sha`);
      }
    }
    migrateReleaseSources(ctx.storage);
    // Code of a release without this table recorded that Worker as applied and selected another since: its launch is
    // over. While it is still selected, the platform may have rolled it back (`status`, `setWorkerStatus`).
    ctx.storage.sql.exec("DELETE FROM worker_launch WHERE sha IN (SELECT sha FROM releases WHERE json_extract(record_json, '$.status.worker') = 'applied') AND sha IS NOT (SELECT worker_sha FROM release_selection)");
    this.ownLaunch = this.certifyOwnLaunch(WORKER_VERSION ?? null).catch((error: unknown) => console.error(JSON.stringify({ event: 'own_launch_unconfirmed', message: error instanceof Error ? error.message : String(error) })));
    ctx.waitUntil(this.ownLaunch);
    this.announceVersion(WORKER_VERSION ?? null);
  }

  /** The release the GitSpace project runs; a target with no selection, and every new computer, follows it. While the
   * launch of a Worker waits, it is the one from before, whatever the code of a former release recorded since. */
  defaultRelease(): string | null {
    const sha = this.ctx.storage.sql.exec<{ sha: string }>('SELECT sha FROM default_release WHERE id = 1').toArray()[0]?.sha ?? null;
    const waiting = this.workerLaunch();
    return waiting !== null && waiting.sha === sha ? waiting.previous.defaultRelease : sha;
  }

  private saveDefault(sha: string | null): void {
    if (sha === null) this.ctx.storage.sql.exec('DELETE FROM default_release');
    else this.ctx.storage.sql.exec('INSERT INTO default_release(id, sha) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET sha = excluded.sha', sha);
  }

  /** An account with no default yet takes `sha`, the published release it was created from; one with a default keeps
   * it. A release this Worker runs is taken by `adoptDeployed` instead. */
  adoptDefault(sha: string): void {
    if (this.defaultRelease() !== null) return;
    if (!this.findRelease(sha)) throw new ReleaseNotFoundError(sha);
    this.saveDefault(sha);
    this.ctx.waitUntil(notifyMachines(this.env, 'all', ['release']));
  }

  /** The release `adoptDeployed` last took: the commit of the Worker last deployed with its own pin. */
  deployedRelease(): string | null {
    return this.ctx.storage.sql.exec<{ sha: string }>('SELECT sha FROM deployed_release WHERE id = 1').toArray()[0]?.sha ?? null;
  }

  /**
   * The release this Worker was deployed with (`DEFAULT_ACCOUNT_RELEASE` naming this Worker's own commit) is what runs:
   * it becomes the default even over another, with its Worker and frontend applied, and every target selection of
   * another release is cleared so that target follows it. A redeployed install shows its new release this way. Each
   * deployed release is taken once (`deployedRelease`): a launch that later moves the default away from it, while a
   * Worker deployed with its pin still answers, keeps the default it made. `sha` naming another commit changes nothing.
   */
  adoptDeployed(sha: string): void {
    if (sha !== WORKER_VERSION || this.deployedRelease() === sha) return;
    const record = this.findRelease(sha);
    if (!record) throw new ReleaseNotFoundError(sha);
    record.status.worker = 'applied';
    record.status.frontend = 'applied';
    record.error = null;
    this.saveRecord(record);
    this.ctx.storage.sql.exec('DELETE FROM worker_launch');
    const desired = this.desired();
    if (ALL_TARGETS.some(target => desired[target] !== null && desired[target] !== sha)) {
      for (const target of ALL_TARGETS) if (desired[target] !== sha) desired[target] = null;
      this.saveDesired({ ...desired, updatedAt: new Date().toISOString() });
    }
    this.saveDefault(sha);
    this.ctx.storage.sql.exec('INSERT INTO deployed_release(id, sha) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET sha = excluded.sha', sha);
    this.ctx.waitUntil(notifyMachines(this.env, 'all', ['release']));
  }

  /** A commit of the GitSpace project or a published release, selected for every target and with its Worker applied,
   * becomes the default. A workspace's release is a trial and never does. */
  private promoteDefault(record: ReleaseRecord): void {
    const desired = this.desired();
    if (record.source?.kind !== 'canonical' && record.source?.kind !== 'release') return;
    if (record.status.worker !== 'applied' || ALL_TARGETS.some(target => desired[target] !== record.sha)) return;
    this.saveDefault(record.sha);
  }

  hasRelease(sha: string): boolean {
    return this.findRelease(sha) !== null;
  }

  /** The canonical branch head this account last read; status serves it and never reaches the canonical repository. */
  canonicalHead(): CanonicalHead | null {
    const row = this.ctx.storage.sql.exec<{ record_json: string }>('SELECT record_json FROM canonical_head WHERE id = 1').toArray()[0];
    return row ? canonicalHeadSchema.parse(JSON.parse(row.record_json)) : null;
  }

  recordCanonicalHead(value: CanonicalHead): void {
    const head = canonicalHeadSchema.parse(value);
    this.ctx.storage.sql.exec('INSERT INTO canonical_head(id, record_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET record_json = excluded.record_json', JSON.stringify(head));
  }

  /** Whether a launch is being built or applied. */
  launchRunning(): boolean {
    return this.latestLaunch()?.status === 'running';
  }

  /** Whether `machineId` reported the latest launch. */
  private reportedBy(machineId: string): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM latest_launch WHERE machine_id=?', machineId).toArray().length > 0;
  }

  /** Keeps the account's latest launch as its building machine reports it; an older report of the same launch never
   * overwrites a newer one, nor another machine's launch one that runs. False, recording nothing, for a launch nobody
   * asked the machine for (`asked`) that is not the latest one it reported already. A Worker on a release that does not
   * judge this leaves `asked` out. */
  recordLaunchProgress(machineId: string, value: LaunchProgress, asked: boolean | undefined): boolean {
    const progress = launchProgressSchema.parse(value);
    const stored = this.latestLaunch();
    if (asked === false && (stored?.launchId !== progress.launchId || !this.reportedBy(machineId))) return false;
    if (stored?.status === 'running' && stored.launchId !== progress.launchId && !this.reportedBy(machineId)) throw new Error(LAUNCH_RUNNING);
    if (stored?.launchId === progress.launchId && stored.updatedAt > progress.updatedAt) return true;
    this.ctx.storage.sql.exec(
      'INSERT INTO latest_launch(id, machine_id, record_json) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET machine_id = excluded.machine_id, record_json = excluded.record_json',
      machineId, JSON.stringify(progress),
    );
    this.tellBrowsers();
    return true;
  }

  /** The launch's outcome, recorded where its release is applied: a machine that builds and launches its own release is
   * replaced by it, sometimes before this launch call answers, and could then never report the launch finished. */
  finishLaunch(record: ReleaseRecord, targets: ReleaseTarget[]): void {
    const launch = this.latestLaunch();
    if (launch?.sha === record.sha && launch.status === 'running') this.recordLaunchEnd({ ...launch, targets }, record);
  }

  private recordLaunchEnd(launch: LaunchProgress, record: ReleaseRecord): void {
    const { targets } = launch;
    const failed = (targets.includes('worker') && record.status.worker === 'failed') || (targets.includes('frontend') && record.status.frontend === 'failed');
    const message = failed ? record.error ?? 'Release activation failed' : `worker=${record.status.worker} machine=${targets.includes('machine') ? 'pending' : 'skipped'} frontend=${record.status.frontend}`;
    const finished = launchProgressSchema.parse({ ...launch, phase: failed ? 'failed' : 'launched', message, status: failed ? 'failed' : 'succeeded', error: failed ? message : null, updatedAt: new Date().toISOString() });
    this.ctx.storage.sql.exec('UPDATE latest_launch SET record_json = ? WHERE id = 1', JSON.stringify(finished));
    this.tellBrowsers();
  }

  /** A launch that deploys the Worker replaces the code serving it, so the old version may never answer the launch
   * call (its object is reset mid-request). The new version, starting here, records the launch once the platform runs it:
   * a version also starts to answer the platform's probe, which may still roll it back. A swap that takes longer than
   * this asks is recorded by the next read of the status. Public for the test that starts a version. */
  async certifyOwnLaunch(version: string | null): Promise<void> {
    if (version === null) return;
    for (const delayMs of [0, 2_000, 5_000, 10_000, 20_000]) {
      const launch = this.latestLaunch();
      const running = launch?.status === 'running' && launch.sha === version && launch.targets.includes('worker');
      if (!running && this.workerLaunch()?.sha !== version) return;
      if (delayMs > 0) await scheduler.wait(delayMs);
      const active = await runningWorkerVersion(accountHost(this.env), this.env.ACCOUNT_ID);
      if (active.sha === version) { this.workerRuns(version, await this.inferenceCutover()); return; }
    }
  }

  /**
   * The first start of each version tells machines about the releases they follow, from the code that now serves them:
   * a notice from the launching code reached machines before this code answered, and each read the old answers once and
   * waited (2026-11-26). A published release that older code staged names its frontend by the pin's hash, which no
   * machine computes; it is corrected first (`publishedFrontendTreeHash`). The version counts as announced only once the
   * relay took the notice; a failed one is tried again on the object's next start.
   */
  private announceVersion(version: string | null): void {
    if (version === null) return;
    if (this.ctx.storage.sql.exec<{ version: string }>('SELECT version FROM announced_version WHERE id = 1').toArray()[0]?.version === version) return;
    this.ctx.waitUntil((async () => {
      const selected = this.stored();
      for (const sha of new Set([selected.machine, selected.frontend])) if (sha !== null) await this.correctPublishedFrontend(sha);
      await this.env.RELAY.getByName(this.env.RELAY_NAME).notifyMachines('all', { topics: ['release'] });
      this.ctx.storage.sql.exec('INSERT INTO announced_version(id, version) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version', version);
    })().catch((error: unknown) => console.error(JSON.stringify({ event: 'release_announcement_failed', version, message: error instanceof Error ? error.message : String(error) }))));
  }

  /** A published release staged with its pin's hash for the frontend takes the tree hash machines compute. */
  private async correctPublishedFrontend(sha: string): Promise<void> {
    const record = this.findRelease(sha);
    if (record?.source?.kind !== 'release' || record.artifacts.frontend?.hash !== `sha256:${record.source.pin.slice(41)}`) return;
    const { manifest } = await publishedRelease(this.env, { pin: record.source.pin });
    const hash = await publishedFrontendTreeHash(this.env, manifest.frontend.files);
    const current = this.findRelease(sha);
    if (!current?.artifacts.frontend) return;
    current.artifacts.frontend = { ...current.artifacts.frontend, hash };
    this.saveRecord(current);
  }

  /** The machine building the running launch started a new process, so nothing builds that launch any more. Coming
   * back on the release it was launching means the launch call went through (a Worker launch is also certified by the
   * new Worker); any other restart interrupted it. Only reports older than the new process count, so a launch that
   * process has already begun is never ended here. */
  launcherStarted(machineId: string, value: LauncherStartedInput): void {
    const input = launcherStartedInputSchema.parse(value);
    const row = this.ctx.storage.sql.exec<{ machine_id: string; record_json: string }>('SELECT machine_id, record_json FROM latest_launch WHERE id = 1').toArray()[0];
    if (!row || row.machine_id !== machineId) return;
    const launch = launchProgressSchema.parse(JSON.parse(row.record_json));
    if (launch.status !== 'running' || launch.updatedAt >= input.startedAt) return;
    const record = launch.sha === null ? null : this.findRelease(launch.sha);
    if (record && launch.sha === input.runningSha && launch.phase === 'launch') { this.finishLaunch(record, launch.targets); return; }
    this.endLaunch(launch, `Interrupted: the building machine restarted during ${launch.phase}.`);
  }

  /** A running launch nobody will finish (its machine is gone) stops blocking launches; a later report from its
   * machine still replaces this. */
  discardLaunch(launchId: string): void {
    const launch = this.latestLaunch();
    if (launch?.launchId !== launchId || launch.status !== 'running') return;
    this.endLaunch(launch, 'Discarded: no machine was reporting this launch.');
  }

  private endLaunch(launch: LaunchProgress, message: string): void {
    const ended = launchProgressSchema.parse({ ...launch, phase: 'failed', message, status: 'failed', error: message, updatedAt: new Date().toISOString() });
    this.ctx.storage.sql.exec('UPDATE latest_launch SET record_json = ? WHERE id = 1', JSON.stringify(ended));
    this.tellBrowsers();
  }

  private latestLaunch(): LaunchProgress | null {
    const row = this.ctx.storage.sql.exec<{ record_json: string }>('SELECT record_json FROM latest_launch WHERE id = 1').toArray()[0];
    return row ? launchProgressSchema.parse(JSON.parse(row.record_json)) : null;
  }


  async stage(inputValue: StageReleaseInput, builtBy: string): Promise<ReleaseRecord> {
    const cutover = await this.inferenceCutover();
    const input = stageReleaseInputSchema.parse(inputValue);
    const previous = this.findRelease(input.sha);
    // A partial rebuild cannot certify legacy sibling artifacts it retained.
    const retainsArtifacts = previous && ALL_TARGETS
      .some((target) => input.artifacts[target] === null && previous.artifacts[target] !== null);
    // The running Worker's own sha fingerprints the whole source tree that contains this check.
    const inferenceVersion = input.sha === WORKER_VERSION || (input.inferenceVersion === 1 && (!retainsArtifacts || previous?.inferenceVersion === 1)) ? 1 : undefined;
    if (input.artifacts.worker !== null) this.requireInferenceCompatibility(inferenceVersion, input.sha, cutover);
    const record = releaseRecordSchema.parse({
      ...input,
      inferenceVersion,
      label: previous?.label ?? input.label,
      source: previous ? previous.source : input.source,
      // Targets are independently staged; null must not erase a serving sibling.
      artifacts: {
        worker: input.artifacts.worker ?? previous?.artifacts.worker ?? null,
        machine: input.artifacts.machine ?? previous?.artifacts.machine ?? null,
        frontend: input.artifacts.frontend ?? previous?.artifacts.frontend ?? null,
        portable: input.artifacts.portable ?? previous?.artifacts.portable,
      },
      worker: input.worker ?? previous?.worker ?? null,
      builtBy: previous?.builtBy ?? builtBy,
      createdAt: previous?.createdAt ?? new Date().toISOString(),
      status: previous?.status ?? { worker: 'skipped', frontend: 'skipped', machines: {} },
      error: previous?.error ?? null,
    });
    this.ctx.storage.sql.exec(
      'INSERT INTO releases(sha, created_at, record_json) VALUES (?, ?, ?) ON CONFLICT(sha) DO UPDATE SET created_at = excluded.created_at, record_json = excluded.record_json',
      record.sha, record.createdAt, JSON.stringify(record),
    );
    return record;
  }

  /** Updates only the named target selections; all other targets retain their release. A launch that replaces the Worker
   * moves its other targets once that Worker is live (`workerLive`). `machineId`: the machine that built it, refused
   * while another's launch runs; a Worker on a release that does not judge this leaves it out. */
  async launch(inputValue: LaunchReleaseInput, machineId?: string): Promise<LaunchResult | null> {
    if (machineId !== undefined && this.launchRunning() && !this.reportedBy(machineId)) throw new Error(LAUNCH_RUNNING);
    const cutover = await this.inferenceCutover();
    const input = launchReleaseInputSchema.parse(inputValue);
    const staged = this.findRelease(input.sha);
    if (!staged) return null;
    if (input.targets.includes('worker')) this.requireInferenceCompatibility(staged.inferenceVersion, staged.sha, cutover);
    const targets: ReleaseTarget[] = [...new Set(input.targets)];
    requireArtifacts(staged, targets);
    const waiting = this.workerLaunch();
    if (!targets.includes('worker')) {
      // These targets are this launch's now, whatever a launch of a Worker that is not live yet would select for them.
      if (waiting) this.saveWorkerLaunch({ ...waiting, targets: waiting.targets.filter(target => !targets.includes(target)) });
      staged.error = null;
      return { record: staged, desired: this.select(staged, targets) };
    }
    // This launch takes the place of one whose Worker never ran.
    const replaced = waiting !== null && waiting.sha === this.stored().worker ? this.findRelease(waiting.sha) : null;
    if (waiting !== null && replaced !== null) {
      replaced.status.worker = ranBefore(waiting) ? 'applied' : 'skipped';
      this.restore(replaced, waiting);
    }
    const record = this.findRelease(staged.sha) ?? staged;
    const { worker, machine, frontend } = this.stored();
    const failures = Object.fromEntries(Object.entries(record.status.machines).filter(([, status]) => status === 'failed').map(([machineId]) => [machineId, record.machineErrors?.[machineId] ?? null]));
    this.saveWorkerLaunch({
      sha: record.sha, targets: targets.filter(target => target !== 'worker'),
      previous: { worker, machine, frontend, defaultRelease: this.defaultRelease(), workerStatus: record.status.worker, frontendStatus: record.status.frontend, failures, machineLaunchedAt: record.machineLaunchedAt },
    });
    // The platform may still refuse or roll back this Worker: computers and the web app of a release whose Worker does
    // not run would ask the running one for what it lacks. So its other targets are stored now, for the code of any
    // release that may answer next, and count once the Worker is live (`desired`).
    record.status.worker = 'pending';
    record.error = null;
    this.store(record, targets);
    return { record, desired: this.desired() };
  }

  /** Selects `record` for `targets`, and tells every machine when they follow one of them: also about the release already
   * selected, which asks the machines that failed it to try again. */
  private select(record: ReleaseRecord, targets: readonly ReleaseTarget[]): TenantDesired {
    this.store(record, targets);
    if (targets.includes('machine') || targets.includes('frontend')) this.ctx.waitUntil(notifyMachines(this.env, 'all', ['release']));
    // Its Worker may have been applied by an earlier launch; selecting its last target makes it the default.
    if (record.status.worker === 'applied') this.promoteDefault(record);
    return this.desired();
  }

  /** Stores `record` as the selection of `targets`. */
  private store(record: ReleaseRecord, targets: readonly ReleaseTarget[]): void {
    if (targets.includes('frontend')) record.status.frontend = 'applied';
    if (targets.includes('machine')) {
      for (const [machineId, status] of Object.entries(record.status.machines)) if (status === 'failed') delete record.status.machines[machineId];
      record.machineErrors = {};
      record.machineLaunchedAt = new Date().toISOString();
    }
    this.saveRecord(record);
    const next = { ...this.stored(), updatedAt: new Date().toISOString() };
    for (const target of targets) next[target] = record.sha;
    this.saveDesired(next);
  }

  private saveDesired(desired: TenantDesired): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO release_selection(id, worker_sha, machine_sha, frontend_sha, updated_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET worker_sha = excluded.worker_sha, machine_sha = excluded.machine_sha, frontend_sha = excluded.frontend_sha, updated_at = excluded.updated_at',
      desired.worker, desired.machine, desired.frontend, desired.updatedAt,
    );
    this.tellBrowsers();
  }

  /** The last launch of a Worker that is not live yet: its other targets, which count as selected once it is
   * (`workerLive`), and what was selected before it. */
  private workerLaunch(): WorkerLaunch | null {
    const row = this.ctx.storage.sql.exec<{ record_json: string }>('SELECT record_json FROM worker_launch WHERE id = 1').toArray()[0];
    return row ? workerLaunchSchema.parse(JSON.parse(row.record_json)) : null;
  }

  private saveWorkerLaunch(launch: WorkerLaunch): void {
    this.ctx.storage.sql.exec('INSERT INTO worker_launch(id, sha, record_json) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET sha = excluded.sha, record_json = excluded.record_json', launch.sha, JSON.stringify(launch));
  }

  /** The Worker of `record` is live: the other targets of its launch are selected now. */
  private workerLive(record: ReleaseRecord): void {
    record.status.worker = 'applied';
    record.error = null;
    const waiting = this.workerLaunch();
    if (waiting?.sha !== record.sha) { this.saveRecord(record); this.promoteDefault(record); return; }
    this.ctx.storage.sql.exec('DELETE FROM worker_launch');
    this.select(record, ['worker', ...waiting.targets]);
  }

  /** The platform runs the Worker `sha`: a launch of it that nobody recorded as applied is, and one recorded as failed
   * because the platform's answer was lost did not fail. */
  private workerRuns(sha: string, cutover: boolean): void {
    const record = this.findRelease(sha);
    if (!record || (cutover && record.inferenceVersion !== 1)) return;
    if (this.workerLaunch()?.sha !== sha && (record.status.worker !== 'pending' || this.desired().worker !== sha)) return;
    this.workerLive(record);
    const launch = this.latestLaunch();
    if (launch?.sha === sha && launch.status !== 'succeeded' && launch.targets.includes('worker')) this.recordLaunchEnd(launch, record);
  }

  /** Records the platform's answer to a Worker swap: its status, its error, and the startup Cloudflare measured. A Worker
   * that was refused or rolled back leaves every selection as it was, and the error says so. */
  async setWorkerStatus(sha: string, swap: WorkerSwap): Promise<ReleaseRecord | null> {
    const cutover = swap.status === 'applied' && await this.inferenceCutover();
    const record = this.findRelease(sha);
    if (!record) return null;
    this.requireInferenceCompatibility(record.inferenceVersion, record.sha, cutover);
    const status = releaseStatusSchema.parse(swap.status);
    record.startupTimeMs = swap.startupTimeMs;
    record.startupWarning = workerStartupWarning(swap.startupTimeMs);
    if (status === 'applied') { this.workerLive(record); return record; }
    record.status.worker = status;
    record.error = swap.error;
    const waiting = this.workerLaunch();
    if (waiting?.sha === sha) this.putBack(record, waiting, swap.runs === sha);
    else this.saveRecord(record);
    return record;
  }

  /** The launch of the Worker of `record` failed, as its status and error say: what was selected before it is selected
   * again, and the error names the parts that stayed. `runs`: the platform could not put the former Worker back, so
   * this one is what runs, and stays selected. */
  private putBack(record: ReleaseRecord, waiting: WorkerLaunch, runs = false): void {
    const kept = waiting.targets.map(target => target === 'machine' ? 'the computers' : 'the web app');
    if (kept.length > 0) {
      const reason = (record.error ?? 'The Worker was not replaced').slice(0, 3_900).replace(/[.\s]+$/, '');
      record.error = `${reason}. Nothing else changed. Still on the release from before: ${kept.join(' and ')}.`;
    }
    this.restore(record, runs ? { ...waiting, previous: { ...waiting.previous, worker: record.sha } } : waiting);
    // It runs as it did: only its launch failed.
    const stillRuns = !runs && ranBefore(waiting);
    if (stillRuns) this.saveRecord({ ...record, status: { ...record.status, worker: 'applied' }, error: null });
    // Kept for `workerRuns`, unless the platform names a Worker that is not this launch's doing.
    if (runs || stillRuns) this.ctx.storage.sql.exec('DELETE FROM worker_launch');
    const launch = this.latestLaunch();
    if (launch?.sha === record.sha && launch.status !== 'failed' && launch.targets.includes('worker')) this.recordLaunchEnd(launch, record);
  }

  /** Undoes what the launch of a Worker that never ran wrote: the selection, the default release, and on its `record`
   * the web app's status and the computers' failures. What a later launch or a computer wrote since stays. */
  private restore(record: ReleaseRecord, { targets, previous }: WorkerLaunch): void {
    if (targets.includes('frontend')) record.status.frontend = previous.frontendStatus;
    if (targets.includes('machine')) {
      record.machineLaunchedAt = previous.machineLaunchedAt;
      for (const [machineId, error] of Object.entries(previous.failures)) {
        if (record.status.machines[machineId] !== undefined) continue;
        record.status.machines[machineId] = 'failed';
        if (error !== null) record.machineErrors = { ...record.machineErrors, [machineId]: error };
      }
    }
    this.saveRecord(record);
    const defaultRelease = this.defaultRelease();
    this.saveDesired({ ...this.desired(), worker: previous.worker, updatedAt: new Date().toISOString() });
    this.saveDefault(defaultRelease);
  }

  /**
   * Applies a release the account already holds to `targets` — the default (Back to default), a published release or any
   * other it kept — with no machine: the platform swaps the Worker, and the other selections change once it is live
   * (`launch`). Recorded as the latest launch, which the new Worker finishes when the swap replaces this object before
   * the platform answers. One that can't be launched (`launchRefusal`) is refused before anything changes.
   */
  async startHeldLaunch(sha: string, targets: ReleaseTarget[]): Promise<LaunchProgress> {
    const cutover = await this.inferenceCutover();
    if (this.launchRunning()) throw new Error(LAUNCH_RUNNING);
    const held = this.findRelease(sha);
    if (!held) throw new ReleaseNotFoundError(sha);
    const refusal = launchRefusal(held, this.runningRelease(), cutover);
    if (refusal !== null) throw new Error(`${held.label} can’t be launched. ${refusal}`);
    requireArtifacts(held, targets);
    const now = new Date().toISOString();
    const progress = launchProgressSchema.parse({ launchId: crypto.randomUUID(), source: { kind: 'release', sha }, targets, sha, phase: 'launch', message: `launching into ${targets.join(', ')}`, status: 'running', error: null, startedAt: now, updatedAt: now });
    this.recordLaunchProgress(ACCOUNT_LAUNCHER, progress, true);
    const launched = await this.launch({ sha, targets });
    if (!launched) throw new ReleaseNotFoundError(sha);
    if (!targets.includes('worker')) { this.finishLaunch(launched.record, targets); return this.latestLaunch() ?? progress; }
    this.ctx.waitUntil((async () => {
      const outcome = await deployReleaseWorker(this.env, this.env.ACCOUNT_ID, launched.record);
      const record = await this.setWorkerStatus(sha, outcome) ?? launched.record;
      this.finishLaunch(record, targets);
      // Last: this object restarts too when it runs older code.
      if (outcome.status === 'applied') await restartObjectsForRelease(this.env, this.env.ACCOUNT_ID, sha);
    })().catch((error: unknown) => {
      // Storage refuses an instance the swap replaced; the new Worker certifies the launch (`certifyOwnLaunch`).
      console.warn(JSON.stringify({ event: 'held_launch_ended', sha, message: error instanceof Error ? error.message : String(error) }));
    }));
    return progress;
  }

  /** Back to default: every target returns to the default release. */
  backToDefault(): Promise<LaunchProgress> {
    const sha = this.defaultRelease();
    if (sha === null) throw new Error('This team has no default release yet: launch the GitSpace project\'s branch or a published release first');
    return this.startHeldLaunch(sha, [...ALL_TARGETS]);
  }

  async machineApplied(machineId: string, inputValue: MachineAppliedInput): Promise<ReleaseRecord | null> {
    const input = machineAppliedInputSchema.parse(inputValue);
    const record = this.findRelease(input.sha);
    if (!record) return null;
    const failedBefore = record.status.machines[machineId] === 'failed';
    record.status.machines[machineId] = input.status;
    const machineErrors = { ...record.machineErrors };
    delete machineErrors[machineId];
    if (input.status === 'failed') machineErrors[machineId] = input.error ?? `Machine ${machineId} failed to apply ${input.sha}`;
    record.machineErrors = machineErrors;
    if (input.status !== 'failed') {
      this.ctx.storage.sql.exec(
        'INSERT INTO machines(machine_id, sha, generation, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(machine_id) DO UPDATE SET sha = excluded.sha, generation = excluded.generation, updated_at = excluded.updated_at',
        machineId, input.sha, input.generation, new Date().toISOString(),
      );
    }
    this.saveRecord(record);
    if (failedBefore !== (input.status === 'failed')) this.ctx.waitUntil(needsYouChanged(this.env));
    return record;
  }

  /** Which of `machineIds` failed to update to the release they are asked to follow, and why. */
  async failedUpdates(machineIds: readonly string[]): Promise<{ machineId: string; release: string; error: string | null }[]> {
    const running = new Map(this.ctx.storage.sql.exec<{ machine_id: string; sha: string | null }>('SELECT machine_id, sha FROM machines').toArray().map((row) => [row.machine_id, row.sha]));
    const failed = await Promise.all(machineIds.map(async (machineId) => {
      const { releaseSha } = await this.machineExecutionAdmission(machineId);
      const record = releaseSha === null || releaseSha === running.get(machineId) ? null : this.findRelease(releaseSha);
      return record?.status.machines[machineId] === 'failed' ? [{ machineId, release: record.label, error: record.machineErrors?.[machineId] ?? null }] : [];
    }));
    return failed.flat();
  }

  /** Actual healthy channel activation, acknowledged by the enrolled machine after draining. */
  async machineChannelApplied(machineId: string, inputValue: MachineChannelAppliedInput): Promise<void> {
    const input = machineChannelAppliedInputSchema.parse(inputValue);
    this.ctx.storage.sql.exec(
      'INSERT INTO machines(machine_id, sha, generation, updated_at) VALUES (?, NULL, ?, ?) ON CONFLICT(machine_id) DO UPDATE SET sha = NULL, generation = excluded.generation, updated_at = excluded.updated_at',
      machineId, input.generation, new Date().toISOString(),
    );
  }

  async machineProtocol(machineId: string, inputValue: z.input<typeof machineProtocolInputSchema>): Promise<MachineExecutionAdmission> {
    const input = machineProtocolInputSchema.parse(inputValue);
    await this.ctx.storage.put(`machine-protocol:${machineId}`, input);
    if (input.version !== MACHINE_EXECUTION_PROTOCOL_VERSION) await this.resolveMachineDefault(machineId);
    return this.machineExecutionAdmission(machineId);
  }

  /** Each machine's platform (`darwin-arm64`, `linux-x64`, …) and features as it last reported them, on connecting or
   * starting. A machine that reported neither is absent. */
  async machineReports(): Promise<Record<string, MachineReport>> {
    const reports: Record<string, MachineReport> = {};
    for (const [key, value] of await this.ctx.storage.list({ prefix: 'machine-protocol:' })) {
      const { platform = null, features = [] } = machineProtocolInputSchema.catch({ version: null }).parse(value);
      if (platform || features.length) reports[key.slice('machine-protocol:'.length)] = { platform, features };
    }
    return reports;
  }

  /** The default release, when machines can follow it (a machine build or portable files). */
  private defaultMachineRelease(): ReleaseRecord | null {
    const sha = this.defaultRelease();
    const record = sha === null ? null : this.findRelease(sha);
    return record && (record.artifacts.portable || record.artifacts.machine) ? record : null;
  }

  /** The release a new computer installs from (`/install`): the selected machine release when every platform can follow
   * it, else the default. */
  installRelease(): { sha: string; portable: ReleaseArtifact } | null {
    const desired = this.desired().machine;
    const selected = desired === null ? null : this.findRelease(desired);
    const record = selected?.artifacts.portable ? selected : this.defaultMachineRelease();
    return record?.artifacts.portable ? { sha: record.sha, portable: record.artifacts.portable } : null;
  }

  private async resolveMachineDefault(machineId: string): Promise<void> {
    if (this.desired().machine !== null) return;
    const followed = this.defaultMachineRelease();
    if (!followed) {
      await this.ctx.storage.put(`machine-default-error:${machineId}`, 'The team has no default release machines can follow yet: launch the GitSpace project\'s branch or a published release.');
      return;
    }
    await this.ctx.storage.put(`machine-default:${machineId}`, followed.sha);
    await this.ctx.storage.delete(`machine-default-error:${machineId}`);
  }

  async machineExecutionAdmission(machineId: string): Promise<MachineExecutionAdmission> {
    const stored = await this.ctx.storage.get(`machine-protocol:${machineId}`);
    const protocol = stored === undefined ? { version: null, blocker: null } : machineProtocolInputSchema.parse(stored);
    const selected = await this.ctx.storage.get(`machine-default:${machineId}`);
    const releaseSha = this.desired().machine ?? (selected === undefined ? null : z.string().parse(selected));
    if (protocol.version === MACHINE_EXECUTION_PROTOCOL_VERSION) return { version: protocol.version, required: MACHINE_EXECUTION_PROTOCOL_VERSION, state: 'ready', releaseSha, error: null };
    const record = releaseSha === null ? null : this.findRelease(releaseSha);
    const updateError = this.desired().machine === null ? await this.ctx.storage.get(`machine-default-error:${machineId}`) : undefined;
    const error = protocol.blocker ?? (updateError !== undefined ? z.string().parse(updateError)
      : record?.status.machines[machineId] === 'failed' ? record.machineErrors?.[machineId] ?? 'Machine update failed; select a repaired release to retry.'
      : !record?.artifacts.machine && !record?.artifacts.portable ? 'Waiting for the authenticated machine to negotiate its native update target.'
      : null);
    return { version: protocol.version, required: MACHINE_EXECUTION_PROTOCOL_VERSION, state: error ? 'blocked' : 'updating', releaseSha, error };
  }

  inferenceCutover(): Promise<boolean> {
    return accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).inferenceCutover();
  }

  private requireInferenceCompatibility(version: number | undefined, sha: string, cutover: boolean): void {
    if (cutover && version !== 1) {
      throw new Error(`Release ${sha} does not support inference profiles. Build and select a release advertising inferenceVersion 1; team-wide credential rollback is disabled.`);
    }
  }

  /** The release this Worker was built as; null when the account holds no record of it. */
  private runningRelease(): ReleaseRecord | null {
    return WORKER_VERSION === undefined ? null : this.findRelease(WORKER_VERSION);
  }

  /** Release acknowledgements are history; only catalog members remain in the current fleet. */
  async status(userId: string, platformWorker: WorkerVersion, requestingMachineId?: string): Promise<DeploymentStatus> {
    const fleet = await accountObject(this.env.FLEET_CATALOG, userId).listMachines();
    const cutover = await this.inferenceCutover();
    const currentIds = new Set<string>();
    for (const machine of fleet) {
      if (machine.desiredState !== 'removed') currentIds.add(machine.id);
    }
    // A machine whose launch call this version's start cut off reads the outcome here, once (`launchRelease`).
    if (requestingMachineId !== undefined && this.workerLaunch()?.sha === (WORKER_VERSION ?? null)) await Promise.race([this.ownLaunch, scheduler.wait(OWN_LAUNCH_WAIT_MS)]);
    // The platform records a Worker as active once it answered with its version. A swap that replaced this object, or
    // whose answer was lost, is known only from there. Of a release that already ran before its launch it says nothing.
    const launched = this.workerLaunch();
    if (platformWorker.sha !== null && !(launched?.sha === platformWorker.sha && ranBefore(launched))) this.workerRuns(platformWorker.sha, cutover);
    // The code of a former release records its own Worker as applied while the platform still probes it, and a failed
    // answer without putting anything back. This version running again says that the probe failed.
    const waiting = this.workerLaunch();
    if (waiting !== null && waiting.sha === this.stored().worker && waiting.sha !== platformWorker.sha && platformWorker.sha === WORKER_VERSION) {
      const record = this.findRelease(waiting.sha);
      if (record && record.status.worker !== 'pending') {
        if (record.status.worker === 'applied') record.error = `The platform went back to ${platformWorker.sha}`;
        record.status.worker = 'failed';
        this.putBack(record, waiting);
      }
    }
    const desired = this.desired();
    if (requestingMachineId && desired.machine === null) {
      await this.resolveMachineDefault(requestingMachineId);
      const selected = await this.ctx.storage.get(`machine-default:${requestingMachineId}`);
      if (selected !== undefined) desired.machine = z.string().parse(selected);
    }
    // The swap that replaced this Worker may never have reached `setWorkerStatus`; the platform keeps its startup.
    if (platformWorker.sha !== null && platformWorker.startupTimeMs !== null) {
      const record = this.findRelease(platformWorker.sha);
      if (record && record.startupTimeMs !== platformWorker.startupTimeMs) {
        record.startupTimeMs = platformWorker.startupTimeMs;
        record.startupWarning = workerStartupWarning(platformWorker.startupTimeMs);
        this.saveRecord(record);
      }
    }
    const machines: DeploymentStatus['current']['machines'] = {};
    for (const row of this.ctx.storage.sql.exec<MachineRow>('SELECT machine_id, sha, generation FROM machines ORDER BY machine_id').toArray()) {
      if (!currentIds.has(row.machine_id)) continue;
      machines[row.machine_id] = { sha: row.sha, generation: row.generation };
    }
    const releases = this.ctx.storage.sql.exec<ReleaseRow>('SELECT record_json FROM releases ORDER BY created_at DESC, sha').toArray()
      .map((row) => this.parseRecord(row.record_json, desired.worker));
    const running = this.runningRelease();
    const refusals: NonNullable<DeploymentStatus['refusals']> = {};
    for (const release of releases) {
      const refusal = launchRefusal(release, running, cutover);
      if (refusal !== null) refusals[release.sha] = refusal;
    }
    const machineExecution: NonNullable<DeploymentStatus['machineExecution']> = {};
    for (const machineId of currentIds) {
      const { version, required, state: admission, releaseSha: targetSha, error } = await this.machineExecutionAdmission(machineId);
      const runningSha = machines[machineId]?.sha ?? null;
      const target = targetSha === null || targetSha === runningSha ? null : targetSha;
      const record = target === null ? undefined : releases.find((release) => release.sha === target);
      // The machine's own report of failing the release it is asked to follow, kept on that release's record.
      const failed = record?.status.machines[machineId] === 'failed';
      const { waiting } = machineProtocolInputSchema.catch({ version: null }).parse(await this.ctx.storage.get(`machine-protocol:${machineId}`));
      const update: MachineReleaseUpdate | null = target === null ? null
        : failed ? { sha: target, state: 'failed', error: record?.machineErrors?.[machineId] ?? null }
        : { sha: target, state: 'updating', error: null, ...(waiting?.sha === target ? { waitingSince: waiting.since } : {}) };
      machineExecution[machineId] = { version, required, admission, targetSha, error, runningSha, update };
    }
    const machineFeatures: NonNullable<DeploymentStatus['machineFeatures']> = {};
    for (const [machineId, report] of Object.entries(await this.machineReports())) if (currentIds.has(machineId) && report.features.length) machineFeatures[machineId] = report.features;
    const version = WORKER_VERSION ?? null;
    const worker = { sha: version === 'channel' || version?.startsWith('channel:') ? null : version, version };
    return deploymentStatusSchema.parse({
      desired, defaultRelease: this.defaultRelease(), current: { worker, machines, ...(platformWorker.version !== version ? { platformWorker } : {}) }, releases, refusals, machineExecution, machineFeatures, launch: this.latestLaunch(), canonical: this.canonicalHead(),
      upgrades: accountUpgrades(accountHost(this.env)),
    });
  }

  /** The frontend tree to serve: the selected release's, else the default's; null when the account has neither. */
  frontend(): FrontendRelease | null {
    const sha = this.desired().frontend ?? this.defaultRelease();
    if (!sha) return null;
    const record = this.findRelease(sha);
    if (!record || record.artifacts.frontend === null) return null;
    return { sha: record.sha, keyPrefix: record.artifacts.frontend.key };
  }

  /** The frontends that may have been served before `frontend()`, the last staged first, at most `count`: those launched,
   * and published releases, since the one an account started on ran as its default without a launch. */
  formerFrontends(count: number): FrontendRelease[] {
    const current = this.frontend()?.sha;
    const rows = this.ctx.storage.sql.exec<ReleaseRow>(
      `SELECT record_json FROM releases WHERE sha IS NOT ?
         AND (json_extract(record_json, '$.status.frontend') = 'applied' OR json_extract(record_json, '$.source.kind') = 'release')
       ORDER BY created_at DESC, sha LIMIT ?`, current ?? null, count,
    ).toArray();
    return rows.flatMap((row) => {
      const record = this.parseRecord(row.record_json, this.desired().worker);
      return record.artifacts.frontend === null ? [] : [{ sha: record.sha, keyPrefix: record.artifacts.frontend.key }];
    });
  }

  /** What each target runs or is asked to run: `stored`, but the targets a launch still waiting for its Worker selected
   * are shown as they were before it. */
  private desired(): TenantDesired {
    const desired = this.stored(), waiting = this.workerLaunch();
    for (const target of waiting?.targets ?? []) if (waiting !== null && desired[target] === waiting.sha) desired[target] = waiting.previous[target];
    return desired;
  }

  private stored(): TenantDesired {
    const row = this.ctx.storage.sql.exec<DesiredRow>('SELECT worker_sha, machine_sha, frontend_sha, updated_at FROM release_selection WHERE id = 1').toArray()[0];
    if (!row) return { worker: null, machine: null, frontend: null, updatedAt: new Date(0).toISOString() };
    return tenantDesiredSchema.parse({ worker: row.worker_sha, machine: row.machine_sha, frontend: row.frontend_sha, updatedAt: row.updated_at });
  }

  /** A release held by reference to the channel: its pin, portable manifest key and frontend tree hash; null for one in
   * account storage. */
  publishedRelease(sha: string): { pin: string; portableKey: string | null; frontendHash: string | null } | null {
    const record = this.findRelease(sha);
    return record?.source?.kind === 'release' ? { pin: record.source.pin, portableKey: record.artifacts.portable?.key ?? null, frontendHash: record.artifacts.frontend?.hash ?? null } : null;
  }

  /**
   * A release staged by a launcher that predates capability stamps (every first cutover deploy) is
   * certified once this Worker runs as that release: its sha fingerprints the complete source tree,
   * so all of that release's artifacts were built from source containing this code.
   */
  private findRelease(sha: string): ReleaseRecord | null {
    const row = this.ctx.storage.sql.exec<ReleaseRow>('SELECT record_json FROM releases WHERE sha = ?', sha).toArray()[0];
    if (!row) return null;
    const record = this.parseRecord(row.record_json, this.desired().worker);
    if (sha === WORKER_VERSION && record.inferenceVersion !== 1) {
      record.inferenceVersion = 1;
      this.saveRecord(record);
    }
    return record;
  }

  /** A stored record with its never-launched targets `skipped`. Records staged before that was the initial status say
   * `pending` there: a Worker is pending only while it is the selected Worker awaiting its swap (`launch` selects it
   * with `pending`), and a frontend never is (`launch` applies it at once). */
  private parseRecord(json: string, desiredWorker: string | null): ReleaseRecord {
    const record = releaseRecordSchema.parse(JSON.parse(json));
    if (record.status.worker === 'pending' && record.sha !== desiredWorker) record.status.worker = 'skipped';
    if (record.status.frontend === 'pending') record.status.frontend = 'skipped';
    return record;
  }

  private saveRecord(record: ReleaseRecord): void {
    const json = JSON.stringify(record);
    // A read of the status may save what it read: an open tab that is told reads again, so only a change is told.
    if (this.ctx.storage.sql.exec('UPDATE releases SET record_json = ? WHERE sha = ? AND record_json <> ?', json, record.sha, json).rowsWritten > 0) this.tellBrowsers();
  }

  private telling = false;
  /** The account's open tabs read the release again. What one call changes is told once, after it. */
  private tellBrowsers(): void {
    if (this.telling) return;
    this.telling = true;
    this.ctx.waitUntil((async () => {
      await Promise.resolve();
      this.telling = false;
      await notifyBrowsers(this.env, [{ ...accountLiveKey('deployment'), version: Date.now() }]);
    })());
  }
}
