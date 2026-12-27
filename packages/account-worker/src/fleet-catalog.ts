import { accountObject } from './account-objects.js';
import { LiveChanges } from './live-changes.js';
import { notifyBrowsers } from './live-notices.js';
import { confirmMachinePresence, notifyMachines } from './machine-notices.js';
import { z } from 'zod';
import { machineTelemetrySampleSchema, type MachineTelemetry, type MachineTelemetrySample } from '@gitspace/protocol';
import { cloudImageChoiceSchema, cloudImageOperationActive, cloudImageOperationCancellable, cloudImageProviderStatusSchema, cloudImageSelectionSchema, cloudImageStateSchema, type CloudImageChoice, type CloudImageSelection, type CloudImageState } from '@gitspace/protocol/cloud-image';
import { machineDiscardConfirmationSchema, machineDiscardScopeSchema, MachineHoldsWork, machineOnlyWorkSchema, type MachineDiscardConfirmation, type MachineDiscardScope, type MachineOnlyWork } from '@gitspace/protocol/machine-discard';
import { cloudImageProviderCall, prepareCloudImage, resolveCloudImage, runCloudImageOperation, type CloudImageOperationStore } from './sandbox-rollout.js';
import { controlCloudflareSandboxMachine, controlCloudflareSandboxReplacement, createCloudflareSandboxMachine } from './sandbox-provisioner.js';
import { controlFleetMachine, ownedWorkspaceScopes } from './application.js';
import { listMachineAttachments, releaseMachineInWorkspaces, visitBounded, type MachineLossReason } from './runtime-machine-loss.js';
import type { SpaceAuthorityRecord } from '@gitspace/protocol-workspace';
import type { RuntimeAttachment } from '@gitspace/protocol-runtime';
import { assignedCapabilities } from '@gitspace/runtime-workspace-do';
import { layoutNeeds, machineCapabilities, MachineWorkspaceAssignmentsSchema, type MachineWorkspaceAssignments } from './runtime-attachments.js';
import { DirectoryPublisher, type DirectoryPublication } from './account-directory.js';
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';
import { machineCommandSettingsSchema, projectCommandSettingsSchema, type MachineCommandSettings, type MachineCommandsRead, type ProjectCommandSettings } from '@gitspace/protocol/machine-commands';
import { needsYouChanged } from './needs-you/reader.js';
import { BudgetedDurableObject } from './storage-quarantine.js';
import { MachineProfileStore } from './machine-profiles.js';
import { acrossRelease } from './release-worker.js';
import type { MachineProfile, MachineProfileDecisionInput, MachineProfileReadiness, MachineProfilesView, ProfileApproverRole, ProfileDecider, ProfileMachine, ProfileProposalView, ProjectMachineProfile } from '@gitspace/protocol-environment';
export type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';

/** Cloud machines one account may hold at once; provisioning and stopped ones still count. */
export const CLOUD_MACHINE_LIMIT = 10;
/** Each provisioning attempt is a lease: one not finished by its deadline is fenced and retried. */
export const SANDBOX_PROVISIONING_ATTEMPT_MS = 15 * 60_000;
/** After this many attempts the sandbox is destroyed so a machine that never became ready cannot keep billing. */
export const SANDBOX_PROVISIONING_ATTEMPTS = 3;
export const SANDBOX_PROVISIONING_RETRY_DELAY_MS = 60_000;
/** An image operation recording no progress this long is rolled back, or ended with its barrier released. */
export const CLOUD_IMAGE_OPERATION_DEADLINE_MS = 30 * 60_000;
/** A machine power transition (stop, start, destroy) is a lease: a row still carrying its operation id this long after
 * it started is settled by the fleet alarm, even when the request that began it died. Longer than the slowest chain of
 * bounded provider calls in one transition (`SANDBOX_PROVIDER_DEADLINE_MS`). */
export const MACHINE_OPERATION_LEASE_MS = 20 * 60_000;
const FORCED_DISCARD_TTL_MS = 15 * 60_000;
/** A running cloud sandbox with no usable attachment intent this long is stopped (slept, never destroyed). */
export const CLOUD_MACHINE_IDLE_STOP_MS = 30 * 60_000;
export const CLOUD_MACHINE_IDLE_CHECK_MS = 5 * 60_000;
/** An idle cloud machine that can't be stopped, because work is only on it, is told of after running this long for it. */
export const CLOUD_MACHINE_AWAKE_TOLD_MS = 60 * 60_000;
/** A machine attached to any workspace keeps running: its checkout, terminals and services are in use. */
export function attachmentKeepsMachineRunning(attachment: RuntimeAttachment): boolean {
  return attachment.state !== 'detached';
}
const MACHINE_WORKSPACE_INDEX = 'machine-workspace-index';
export type MachineWorkspace = { projectId: string; workspaceId: string };
const MachineWorkspacesSchema = z.array(z.object({ projectId: z.string(), workspaceId: z.string() }));
const MachineLossReasonSchema = z.enum(['machine-destroyed', 'machine-revoked']);
/** Progress of the one-time placement index (`indexMachinePlacements`): `'listed'` once the workspaces to read are in
 * `machine_placement_reads`, `true` once each was read. */
const MACHINE_PLACEMENT_INDEX = 'machine-placement-index';
/** Workspaces one idle alarm run reads while the placement index is being built; the next batch follows at once. */
const MACHINE_PLACEMENT_INDEX_BATCH = 20;
/** Consecutive failed reads after which the idle stop names an unread workspace on each running cloud machine. */
export const MACHINE_PLACEMENT_READ_ATTEMPTS = 3;
/** Every idle-stop status written as a machine's `error` begins with this, so the idle stop replaces or clears only its own. */
const IDLE_STOP_PAUSED = 'Idle stop is paused';
/** A listed workspace whose placement read failed: its name when the account still lists it, and the failed reads so far. */
type UnreadWorkspace = { workspaceId: string; name: string | null; failures: number; reason: string };
type PlacementIndexProgress = { complete: boolean; progressed: boolean; remaining: number; failed: UnreadWorkspace[] };
/** Set once the stops an earlier release's operation expiry left timed out were reopened for the expiry to settle. */
const STOP_TIMEOUTS_RESETTLED = 'stop-timeouts-resettled';
/** The error an earlier release's `expireMachineOperations` wrote on a stop whose provider answered online or offline. */
const EXPIRED_STOP_ERROR = /^Machine stop operation timed out after \d+ minutes; the provider reports it (offline|online)\. Retry the action\.$/;
/** A lost machine's sweep of every workspace (`sweepLostMachine`) starts this long after the request that lost it,
 * which has released the machine's indexed workspaces itself by then. */
const MACHINE_SWEEP_DELAY_MS = 60_000;
/** Workspaces one alarm run of a sweep releases; the next batch follows at once. */
const MACHINE_SWEEP_BATCH = 20;
/** Workspaces whose sweep release failed are tried again after this long. */
const MACHINE_SWEEP_RETRY_MS = 10 * 60_000;
/** Passes over the failed workspaces before a sweep stops retrying them and logs them. */
const MACHINE_SWEEP_PASSES = 6;
const SANDBOX_ABANDONED = `Sandbox provisioning failed after ${SANDBOX_PROVISIONING_ATTEMPTS} attempts and its cloud machine was destroyed so it cannot keep billing. Destroy this entry and create a new machine.`;
/** What GitSpace asked a machine to do for someone where the machine may hold no attachment (`machine_tasks`), with how
 * long the request stands when nothing ends it sooner:
 *
 * - `launch`: build and launch a release (`deployment.launch`). `ref` is the launch's id once the machine answered it, and
 *   `release` the one release it may stage and launch. Its last progress report ends it.
 * - `copy`: copy a project's repository in (`project.seed`). `ref` is the copy's id once the machine answered it. A read
 *   of the copy that finds it over ends it.
 * - `origin`: read a project's origin (`project.remote.branches`). Its answer ends it.
 * - `mcp`: run one call to an MCP server the machine hosts (`dispatchRuntimeMcp`). The call's end ends it. */
const MACHINE_TASK_MS = { launch: 3 * 60 * 60_000, copy: 6 * 60 * 60_000, origin: 5 * 60_000, mcp: 30 * 60_000 } as const;
export type MachineTaskKind = keyof typeof MACHINE_TASK_MS;
export interface MachineTask {
  readonly kind: MachineTaskKind;
  /** The one project it is for; null for a launch. */
  readonly projectId: string | null;
  readonly ref: string;
}
/** How long a machine reads what it needs to clean up a checkout it asked about (`beginMachineCleanups`): as long as it
 * waits before it asks about one it kept again. */
const MACHINE_CLEANUP_MS = 60 * 60_000;
/** A machine as every signed request of its key is judged by (`machine-access.ts`). `workspaces`: those it has work from,
 * an attachment that is not detached, or one being made. `tasks`: what it was asked to do now; null where the catalog
 * runs a release that does not record it (`readMachine`). */
export interface MachineAdmission {
  readonly label: string;
  /** Whose own computer it is; null for a team machine. */
  readonly owner: string | null;
  readonly workspaces: readonly MachineWorkspace[];
  readonly tasks: readonly MachineTask[] | null;
}

export interface PortableSpaceDefinition {
  projectId: string;
  projectName: string;
  repositoryReference: string | null;
  baseBranch: string;
  spaceId: string;
  kind: 'base' | 'worktree';
  name: string;
  branch: string;
  phase: 'plan' | 'code' | 'review' | 'ship' | null;
}


interface SandboxEnrollment {
  userId: string;
  machineId: string;
  choice: CloudImageChoice;
  environment: Record<string, string>;
}

const pendingMachineDiscardSchema = z.object({
  confirmation: machineDiscardConfirmationSchema,
  workspaces: z.array(machineDiscardScopeSchema),
});

export class FleetCatalogDO extends BudgetedDurableObject {
  private readonly changes: LiveChanges;
  private readonly directory: DirectoryPublisher;
  private readonly profiles: MachineProfileStore;
  private readonly imageRuns = new Map<string, { run: Promise<void>; current: boolean }>();
  private readonly provisioningRuns = new Map<string, Promise<void>>();
  private alarmLine: Promise<void> = Promise.resolve();
  private imageDefaultRun: Promise<CloudImageChoice> | null = null;
  private imageDefaultInitialization: Promise<CloudImageChoice> | null = null;
  private workspaceIndexing: Promise<void> | null = null;
  private placementIndexing: Promise<void> = Promise.resolve();
  /** Workspaces asked, in the background, to write their assignments of a machine here, by `machine:workspace`. */
  private readonly assignmentRequests = new Map<string, Promise<void>>();
  /** Monotonic round-robin cursor for equal-load automatic machine placement (`placementLoad`). */
  private placementCursor = 0;
  /** Single-flight presence confirmations and last-confirmed timestamps per machine (prevents 128-call stampedes on deploy/reconnect). */
  private readonly presenceConfirmInFlight = new Map<string, Promise<void>>();
  private readonly presenceConfirmedAt = new Map<string, number>();
  /** Ephemeral host telemetry per machine (kept strictly in memory — never written to SQLite). */
  private readonly machineTelemetry = new Map<string, { current: MachineTelemetrySample; history: number[] }>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.changes = new LiveChanges(ctx.storage, (notices) => { ctx.waitUntil(notifyBrowsers(env, notices)); });
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS fleet_alarms(owner TEXT PRIMARY KEY, timestamp INTEGER NOT NULL)');
    this.directory = new DirectoryPublisher(ctx, env);
    this.profiles = new MachineProfileStore(ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS space_definitions (
          space_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          definition_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS fleet_machines (
          machine_id TEXT PRIMARY KEY,
          definition_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS destroyed_machines(machine_id TEXT PRIMARY KEY,destroyed_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cloud_images(machine_id TEXT PRIMARY KEY,state_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cloud_image_default(singleton INTEGER PRIMARY KEY CHECK(singleton=1),choice_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cloud_image_operation_ids(operation_id TEXT PRIMARY KEY,machine_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sandbox_enrollments(machine_id TEXT PRIMARY KEY,enrollment_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sandbox_provisioning(machine_id TEXT PRIMARY KEY,attempts INTEGER NOT NULL,deadline_at INTEGER NOT NULL,phase TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS forced_discards(machine_id TEXT PRIMARY KEY,token TEXT NOT NULL,workspaces_json TEXT NOT NULL,issued_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS machine_idle(machine_id TEXT PRIMARY KEY,idle_since INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS machine_awake(machine_id TEXT PRIMARY KEY,since INTEGER NOT NULL,work_json TEXT NOT NULL,told INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS machine_workspaces(machine_id TEXT NOT NULL,workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,PRIMARY KEY(machine_id,workspace_id));
        CREATE TABLE IF NOT EXISTS machine_presence(machine_id TEXT PRIMARY KEY,connected INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS machine_assignments(machine_id TEXT NOT NULL,workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,revision INTEGER NOT NULL,record_json TEXT,PRIMARY KEY(machine_id,workspace_id));
        CREATE TABLE IF NOT EXISTS machine_sweeps(machine_id TEXT PRIMARY KEY,reason TEXT NOT NULL,pending_json TEXT,failed_json TEXT NOT NULL,passes INTEGER NOT NULL,due_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS machine_placements(machine_id TEXT NOT NULL,workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,PRIMARY KEY(machine_id,workspace_id));
        CREATE TABLE IF NOT EXISTS machine_tasks(machine_id TEXT NOT NULL,kind TEXT NOT NULL,project_id TEXT NOT NULL,ref TEXT NOT NULL,asked_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,release_sha TEXT,PRIMARY KEY(machine_id,kind,project_id,ref));
        CREATE TABLE IF NOT EXISTS machine_placement_reads(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,failures INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS machine_commands(machine_id TEXT PRIMARY KEY,settings_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS project_commands(project_id TEXT PRIMARY KEY,settings_json TEXT NOT NULL);
      `);
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS machine_operations(machine_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,deadline_at INTEGER NOT NULL)');
      // Transitions written before operation leases existed lease from their last write.
      for (const row of this.ctx.storage.sql.exec<{ machine_id: string; definition_json: string; updated_at: string }>('SELECT machine_id,definition_json,updated_at FROM fleet_machines').toArray()) {
        const operationId = (JSON.parse(row.definition_json) as Partial<FleetMachineDefinition>).operationId;
        if (typeof operationId === 'string' && !this.hasPendingSandbox(row.machine_id)) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO machine_operations(machine_id,operation_id,deadline_at) VALUES(?,?,?)', row.machine_id, operationId, Date.parse(row.updated_at) + MACHINE_OPERATION_LEASE_MS);
      }
      // No attempt survives an isolate restart; the provisioning lease retries interrupted work shortly.
      const retryAt = Date.now() + SANDBOX_PROVISIONING_RETRY_DELAY_MS;
      for (const row of this.ctx.storage.sql.exec<{ machine_id: string }>('SELECT machine_id FROM sandbox_enrollments').toArray()) {
        this.ctx.storage.sql.exec("INSERT INTO sandbox_provisioning(machine_id,attempts,deadline_at,phase) VALUES(?,1,?,'provisioning') ON CONFLICT(machine_id) DO UPDATE SET deadline_at=excluded.deadline_at WHERE excluded.deadline_at<deadline_at", row.machine_id, retryAt);
        const machine = this.storedMachine(row.machine_id);
        if (machine?.state === 'provisioning') this.saveMachine({
          ...machine, state: 'error', operationId: null, lifecycleRevision: machine.lifecycleRevision + 1,
          error: 'Sandbox provisioning was interrupted; retrying automatically.',
        });
      }
      // An earlier release's expiry settled a stop whose request died by recording the timeout as the machine's error
      // and keeping its online intent, also when the provider reported it offline. Each such stop is reopened, its
      // lease already lapsed, so the operations alarm settles it now (`expireMachineOperations`).
      if (await this.ctx.storage.get(STOP_TIMEOUTS_RESETTLED) !== true) {
        for (const machine of this.storedMachines()) {
          if (machine.provider !== 'cloudflare-sandbox' || machine.operationId !== null || machine.desiredState === 'removed' || !EXPIRED_STOP_ERROR.test(machine.error ?? '')
            || this.hasPendingSandbox(machine.id) || cloudImageOperationActive(this.cloudImage(machine.id))) continue;
          const reopened = this.saveMachine({ ...machine, state: 'sleeping', lifecycleRevision: machine.lifecycleRevision + 1, operationId: crypto.randomUUID() });
          this.ctx.storage.sql.exec('UPDATE machine_operations SET deadline_at=? WHERE machine_id=?', Date.now(), reopened.id);
        }
        await this.ctx.storage.put(STOP_TIMEOUTS_RESETTLED, true);
      }
      this.ctx.storage.sql.exec("DELETE FROM fleet_alarms WHERE owner='directory'");
      if (await this.ctx.storage.get('directory.machineWorkspacesPublished') !== true) {
        if (Object.keys(this.storedMachineWorkspaces()).length > 0) this.publishFleetDirectory();
        await this.ctx.storage.put('directory.machineWorkspacesPublished', true);
      }
      await this.armProvisioning();
      await this.armImageDeadlines();
      await this.armOperations();
      await this.armSweeps();
      if (this.storedMachines().some(machine => machine.provider === 'cloudflare-sandbox' && machine.state === 'online')) await this.scheduleAlarm('idle', Date.now() + CLOUD_MACHINE_IDLE_CHECK_MS);
    });
  }

  async pendingMachineDiscard(machineId: string): Promise<z.infer<typeof pendingMachineDiscardSchema> | null> {
    const stored = await this.ctx.storage.get(`machine-discard:${machineId}`);
    return stored === undefined ? null : pendingMachineDiscardSchema.parse(stored);
  }

  async beginMachineDiscard(input: z.infer<typeof pendingMachineDiscardSchema>): Promise<void> {
    const validated = pendingMachineDiscardSchema.parse(input);
    const prior = await this.pendingMachineDiscard(validated.confirmation.machineId);
    if (prior && JSON.stringify(prior) !== JSON.stringify(validated)) throw new Error('Another confirmed discard is awaiting provider stop recovery');
    await this.ctx.storage.put(`machine-discard:${validated.confirmation.machineId}`, validated);
  }

  async finishMachineDiscard(machineId: string): Promise<void> {
    await this.ctx.storage.delete(`machine-discard:${machineId}`);
  }

  private storedMachineWorkspaces(): Record<string, string[]> {
    const byWorkspace: Record<string, string[]> = {};
    for (const row of this.ctx.storage.sql.exec<{ workspace_id: string; machine_id: string }>('SELECT workspace_id, machine_id FROM machine_workspaces ORDER BY workspace_id, machine_id').toArray()) {
      (byWorkspace[row.workspace_id] ??= []).push(row.machine_id);
    }
    return byWorkspace;
  }

  private publishFleetDirectory(): void {
    this.directory.publish({ source: 'fleet', machines: this.storedMachines(), machineWorkspaces: this.storedMachineWorkspaces() });
  }

  async directoryPublication(): Promise<Extract<DirectoryPublication, { source: 'fleet' }>> {
    await this.confirmPresence(null);
    return { source: 'fleet', cursor: this.directory.version(), machines: this.storedMachines(), machineWorkspaces: this.storedMachineWorkspaces() };
  }

  private scheduleAlarm(owner: 'provisioning' | 'images' | 'idle' | 'operations' | 'sweeps', timestamp: number | null): Promise<void> {
    if (timestamp === null) this.ctx.storage.sql.exec('DELETE FROM fleet_alarms WHERE owner=?', owner);
    else this.ctx.storage.sql.exec('INSERT INTO fleet_alarms(owner,timestamp) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET timestamp=excluded.timestamp WHERE timestamp IS NOT excluded.timestamp', owner, timestamp);
    const operation = this.alarmLine.then(async () => {
      const next = this.ctx.storage.sql.exec<{ timestamp: number | null }>('SELECT MIN(timestamp) AS timestamp FROM fleet_alarms').toArray()[0]?.timestamp ?? null;
      // Inside the alarm handler the fired alarm reads as null, so a still-pending owner re-arms.
      if (next === await this.ctx.storage.getAlarm()) return;
      if (next === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(next);
    });
    this.alarmLine = operation.catch(() => {});
    return operation;
  }

  /** Every resource-holding fleet state is a lease the cloud forces to a terminal state when it lapses. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const due = new Set(this.ctx.storage.sql.exec<{ owner: string }>('SELECT owner FROM fleet_alarms WHERE timestamp<=?', now).toArray().map(row => row.owner));
    if (due.has('provisioning')) await this.expireProvisioningLeases(now);
    if (due.has('images')) await this.expireCloudImageOperations(now);
    if (due.has('idle')) await this.stopIdleSandboxes(now);
    if (due.has('operations')) await this.expireMachineOperations(now);
    if (due.has('sweeps')) await this.sweepLostMachines(now);
  }

  private armOperations(): Promise<void> {
    const next = this.ctx.storage.sql.exec<{ timestamp: number | null }>('SELECT MIN(deadline_at) AS timestamp FROM machine_operations').toArray()[0]?.timestamp;
    return this.scheduleAlarm('operations', next ?? null);
  }

  /** Sweeps every workspace of the account once for a lost machine, from the alarm `MACHINE_SWEEP_DELAY_MS` from now
   * (`releaseMachineAttachments`): it ends the lifecycle runs the machine claimed without an attachment and detaches
   * it wherever an attachment was written while the request released it. Asked again, the sweep starts over. */
  async sweepLostMachine(machineId: string, reason: MachineLossReason): Promise<void> {
    validateId(machineId);
    this.ctx.storage.sql.exec(
      "INSERT INTO machine_sweeps(machine_id,reason,pending_json,failed_json,passes,due_at) VALUES(?,?,NULL,'[]',0,?) ON CONFLICT(machine_id) DO UPDATE SET reason=excluded.reason,pending_json=NULL,failed_json='[]',passes=0,due_at=excluded.due_at",
      machineId, reason, Date.now() + MACHINE_SWEEP_DELAY_MS,
    );
    await this.armSweeps();
  }

  private armSweeps(): Promise<void> {
    const next = this.ctx.storage.sql.exec<{ timestamp: number | null }>('SELECT MIN(due_at) AS timestamp FROM machine_sweeps').toArray()[0]?.timestamp;
    return this.scheduleAlarm('sweeps', next ?? null);
  }

  /** Releases the next `MACHINE_SWEEP_BATCH` workspaces of each due sweep. A sweep lists the account's workspaces at its
   * first batch. The workspaces whose release failed are tried again `MACHINE_SWEEP_RETRY_MS` after the last batch,
   * those still in the account, for `MACHINE_SWEEP_PASSES` passes; then they are logged and the sweep ends. */
  private async sweepLostMachines(now: number): Promise<void> {
    const due = this.ctx.storage.sql.exec<{ machine_id: string; reason: string; pending_json: string | null; failed_json: string; passes: number }>(
      'SELECT machine_id,reason,pending_json,failed_json,passes FROM machine_sweeps WHERE due_at<=?', now,
    ).toArray();
    for (const row of due) {
      const machineId = row.machine_id;
      try {
        const listed = row.pending_json === null ? (await this.listSpaces()).map(space => ({ projectId: space.projectId, workspaceId: space.spaceId })) : MachineWorkspacesSchema.parse(JSON.parse(row.pending_json));
        const failed = [
          ...MachineWorkspacesSchema.parse(JSON.parse(row.failed_json)),
          ...await releaseMachineInWorkspaces(this.env, this.env.ACCOUNT_ID, listed.slice(0, MACHINE_SWEEP_BATCH), machineId, MachineLossReasonSchema.parse(row.reason)),
        ];
        const pending = listed.slice(MACHINE_SWEEP_BATCH);
        if (pending.length > 0) {
          this.ctx.storage.sql.exec('UPDATE machine_sweeps SET pending_json=?,failed_json=?,due_at=? WHERE machine_id=?', JSON.stringify(pending), JSON.stringify(failed), now, machineId);
        } else if (failed.length === 0) {
          this.ctx.storage.sql.exec('DELETE FROM machine_sweeps WHERE machine_id=?', machineId);
        } else if (row.passes + 1 >= MACHINE_SWEEP_PASSES) {
          console.error(JSON.stringify({ event: 'machine_sweep_abandoned', machineId, workspaceIds: failed.map(workspace => workspace.workspaceId) }));
          this.ctx.storage.sql.exec('DELETE FROM machine_sweeps WHERE machine_id=?', machineId);
        } else {
          const present = new Set((await this.listSpaces()).map(space => space.spaceId));
          this.ctx.storage.sql.exec(
            "UPDATE machine_sweeps SET pending_json=?,failed_json='[]',passes=passes+1,due_at=? WHERE machine_id=?",
            JSON.stringify(failed.filter(workspace => present.has(workspace.workspaceId))), now + MACHINE_SWEEP_RETRY_MS, machineId,
          );
        }
      } catch (error) {
        console.error(JSON.stringify({ event: 'machine_sweep_failed', machineId, message: error instanceof Error ? error.message : String(error) }));
        this.ctx.storage.sql.exec('UPDATE machine_sweeps SET due_at=? WHERE machine_id=?', now + MACHINE_SWEEP_RETRY_MS, machineId);
      }
    }
    await this.armSweeps();
  }

  /** Settles the power transitions whose lease lapsed, side by side, from the provider's observed state; the operation
   * id is always cleared so the user can retry.
   * - A stop the provider reports offline is recorded offline with offline intent and no error: the machine stopped
   *   and only the request recording it died. With a confirmed local discard pending it keeps the timeout error, since
   *   stopping again finishes the discard (`checkpointAndStopFleetMachine`).
   * - A stop the provider reports online may have asked its runtime to prepare for replacement, which stops its
   *   services and refuses new work: the runtime is told to cancel that, and the machine stays online with an error
   *   saying the stop did not finish. The idle stop tries again once it is idle.
   * - Anything else: the observed state, or error when the provider cannot be reached, with the timeout as error. */
  private async expireMachineOperations(now: number): Promise<void> {
    const leases = this.ctx.storage.sql.exec<{ machine_id: string; operation_id: string }>('SELECT machine_id,operation_id FROM machine_operations WHERE deadline_at<=?', now).toArray();
    await Promise.all(leases.map(async (lease) => {
      const current = this.storedMachine(lease.machine_id);
      if (!current || current.operationId !== lease.operation_id || this.hasPendingSandbox(lease.machine_id)) {
        this.ctx.storage.sql.exec('DELETE FROM machine_operations WHERE machine_id=? AND operation_id=?', lease.machine_id, lease.operation_id);
        return;
      }
      const observed = current.provider === 'cloudflare-sandbox'
        ? await controlCloudflareSandboxMachine({ env: this.env, userId: this.env.ACCOUNT_ID, machineId: current.id, action: 'status' }).catch(() => null)
        : null;
      const stopping = current.state === 'sleeping' && await this.pendingMachineDiscard(current.id) === null;
      const returnFailure = stopping && observed?.state === 'online'
        ? await controlCloudflareSandboxReplacement({ env: this.env, userId: this.env.ACCOUNT_ID, machineId: current.id, action: 'cancel-replacement' })
          .then(() => null, (error: unknown) => error instanceof Error ? error.message : String(error))
        : null;
      const latest = this.storedMachine(lease.machine_id);
      if (!latest || latest.operationId !== lease.operation_id) return;
      const minutes = MACHINE_OPERATION_LEASE_MS / 60_000;
      const settled: FleetMachineDefinition = {
        ...latest, state: observed?.state ?? 'error', rpcEndpoint: observed ? observed.rpcEndpoint : latest.rpcEndpoint,
        lifecycleRevision: Math.max(latest.lifecycleRevision, observed?.lifecycleRevision ?? 0) + 1, operationId: null,
      };
      if (stopping && observed?.state === 'offline') {
        this.saveMachine({ ...settled, desiredState: 'offline', error: null });
      } else if (stopping && observed?.state === 'online') {
        this.saveMachine({ ...settled, error: returnFailure === null
          ? `Stopping this machine did not finish within ${minutes} minutes; it is still running and takes work again. Stop it again, or it stops on its own once idle.`
          : `Stopping this machine did not finish within ${minutes} minutes; it is still running, and returning it to work failed (${returnFailure}). Stop it again.` });
      } else {
        const transition = latest.state === 'sleeping' ? 'stop' : latest.state === 'resuming' ? 'start' : latest.state === 'deleting' ? 'destroy' : 'lifecycle';
        this.saveMachine({ ...settled, error: `Machine ${transition} operation timed out after ${minutes} minutes; ${observed ? `the provider reports it ${observed.state}` : 'the provider could not be reached'}. Retry the action.` });
      }
    }));
    await this.armOperations();
  }

  /** Stops (sleeps, never destroys) running cloud sandboxes nobody intends to use. A machine's intent is read only
   * from the workspaces the catalog indexes for it: its attachments (`machineWorkspaces`) and its legacy placements
   * (`machinePlacements`; an open one is intent the cloud cannot observe). While the one-time placement index is being
   * built, each run reads `MACHINE_PLACEMENT_INDEX_BATCH` workspaces for it and stops nothing; each running machine's
   * `error` says why (`idleStopStatus`) until the index is built. A workspace that cannot be read keeps every machine
   * running, since it may hold an open placement on one. The due stops run side by side, so a run lasts as long as its
   * slowest stop. Sleep checkpoints first and keeps the machine for Start; a refused checkpoint is recorded on the
   * machine and the next idle window retries. */
  private async stopIdleSandboxes(now: number): Promise<void> {
    const watched = this.storedMachines().filter((machine) => {
      const running = machine.provider === 'cloudflare-sandbox' && machine.state === 'online' && machine.desiredState === 'online' && machine.operationId === null;
      if (!running) {
        this.ctx.storage.sql.exec('DELETE FROM machine_idle WHERE machine_id=?', machine.id);
        this.keptAwake(machine.id, null, now);
      }
      return running;
    });
    if (watched.length === 0) return this.scheduleAlarm('idle', null);
    const index = await this.indexMachinePlacements(MACHINE_PLACEMENT_INDEX_BATCH).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'machine_placement_index_failed', message: error instanceof Error ? error.message : String(error) }));
      return null;
    });
    if (index === null) return this.scheduleAlarm('idle', now + CLOUD_MACHINE_IDLE_CHECK_MS);
    this.showIdleStopStatus(watched, idleStopStatus(index));
    if (!index.complete) return this.scheduleAlarm('idle', index.progressed ? now : now + CLOUD_MACHINE_IDLE_CHECK_MS);
    const due: string[] = [];
    for (const machine of watched) {
      // Intent that cannot be read counts as intent.
      const busy = this.hasPendingSandbox(machine.id) || cloudImageOperationActive(this.cloudImage(machine.id)) || await this.pendingMachineDiscard(machine.id) !== null
        || await this.machineWorkspaces(machine.id).then(workspaces => listMachineAttachments(this.env, this.env.ACCOUNT_ID, workspaces, machine.id))
          .then(attachments => attachments.some(attachmentKeepsMachineRunning), () => true)
        || await ownedWorkspaceScopes(this, machine.id).then(scopes => scopes.length > 0, () => true);
      const idleSince = this.ctx.storage.sql.exec<{ idle_since: number }>('SELECT idle_since FROM machine_idle WHERE machine_id=?', machine.id).toArray()[0]?.idle_since;
      if (busy) {
        this.ctx.storage.sql.exec('DELETE FROM machine_idle WHERE machine_id=?', machine.id);
        this.keptAwake(machine.id, null, now);
      }
      else if (idleSince === undefined) this.ctx.storage.sql.exec('INSERT INTO machine_idle(machine_id,idle_since) VALUES(?,?)', machine.id, now);
      else if (now - idleSince >= CLOUD_MACHINE_IDLE_STOP_MS) {
        this.ctx.storage.sql.exec('DELETE FROM machine_idle WHERE machine_id=?', machine.id);
        due.push(machine.id);
      }
    }
    await Promise.all(due.map(machineId => controlFleetMachine(this.env, this.env.ACCOUNT_ID, machineId, 'sleep').then(() => this.keptAwake(machineId, null, now), (error: unknown) => {
      this.keptAwake(machineId, error instanceof MachineHoldsWork ? error.work : null, now);
      console.error(JSON.stringify({ event: 'cloud_machine_auto_stop_failed', machineId, errorName: error instanceof Error ? error.name : 'UnknownError' }));
    })));
    // The rows people see of them change when the hour is over, not only when a stop is refused.
    if (this.ctx.storage.sql.exec('UPDATE machine_awake SET told=1 WHERE told=0 AND since<=? RETURNING machine_id', now - CLOUD_MACHINE_AWAKE_TOLD_MS).toArray().length) this.ctx.waitUntil(needsYouChanged(this.env));
    await this.scheduleAlarm('idle', now + CLOUD_MACHINE_IDLE_CHECK_MS);
  }

  /** Records what keeps an idle cloud machine from being stopped, since when it first did; null once nothing does. */
  private keptAwake(machineId: string, work: readonly MachineOnlyWork[] | null, now: number): void {
    if (work) this.ctx.storage.sql.exec('INSERT INTO machine_awake(machine_id,since,work_json,told) VALUES(?,?,?,0) ON CONFLICT(machine_id) DO UPDATE SET work_json=excluded.work_json', machineId, now, JSON.stringify(work));
    else if (this.ctx.storage.sql.exec<{ told: number }>('DELETE FROM machine_awake WHERE machine_id=? RETURNING told', machineId).toArray()[0]?.told) this.ctx.waitUntil(needsYouChanged(this.env));
  }

  /** The cloud machines nobody uses that have been running for an hour only because work is nowhere but on them. */
  machinesKeptAwake(): Array<{ machineId: string; since: number; work: MachineOnlyWork[] }> {
    return this.ctx.storage.sql.exec<{ machine_id: string; since: number; work_json: string }>('SELECT machine_id,since,work_json FROM machine_awake WHERE told=1 ORDER BY since,machine_id').toArray()
      .map(row => ({ machineId: row.machine_id, since: row.since, work: z.array(machineOnlyWorkSchema).parse(JSON.parse(row.work_json)) }));
  }

  /** Writes the idle stop's status as the `error` of each of `machines` still running with no transition, replacing
   * only an earlier status; an error an action recorded stays. Null clears the status. */
  private showIdleStopStatus(machines: FleetMachineDefinition[], status: string | null): void {
    for (const { id } of machines) {
      const current = this.storedMachine(id);
      if (!current || current.state !== 'online' || current.desiredState !== 'online' || current.operationId !== null) continue;
      if (current.error !== null && !current.error.startsWith(IDLE_STOP_PAUSED)) continue;
      this.saveMachine({ ...current, error: status });
    }
  }

  private armProvisioning(): Promise<void> {
    const next = this.ctx.storage.sql.exec<{ timestamp: number | null }>("SELECT MIN(deadline_at) AS timestamp FROM sandbox_provisioning WHERE phase IN ('provisioning','releasing')").toArray()[0]?.timestamp;
    return this.scheduleAlarm('provisioning', next ?? null);
  }

  private armImageDeadlines(): Promise<void> {
    const deadlines = this.listCloudImages().flatMap(image => cloudImageOperationActive(image) ? [image.operation!.updatedAt + CLOUD_IMAGE_OPERATION_DEADLINE_MS] : []);
    return this.scheduleAlarm('images', deadlines.length ? Math.min(...deadlines) : null);
  }

  cloudImage(machineId: string): CloudImageState | null {
    const row = this.ctx.storage.sql.exec<{ state_json: string }>('SELECT state_json FROM cloud_images WHERE machine_id=?', machineId).toArray()[0];
    return row ? cloudImageStateSchema.parse(JSON.parse(row.state_json)) : null;
  }

  listCloudImages(): CloudImageState[] {
    return this.ctx.storage.sql.exec<{ state_json: string }>('SELECT state_json FROM cloud_images ORDER BY machine_id').toArray().map(row => cloudImageStateSchema.parse(JSON.parse(row.state_json)));
  }


  saveCloudImage(input: CloudImageState): CloudImageState {
    if (this.hasPendingSandbox(input.machineId)) throw new Error('Finish sandbox provisioning before changing its image');
    return this.writeCloudImage(input);
  }

  private writeCloudImage(input: CloudImageState): CloudImageState {
    const state = cloudImageStateSchema.parse(input);
    const stuckBefore = this.cloudImage(state.machineId)?.operation?.error != null;
    this.ctx.storage.transactionSync(() => {
      if (state.operation) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO cloud_image_operation_ids(operation_id,machine_id) VALUES(?,?)', state.operation.id, state.machineId);
      this.ctx.storage.sql.exec('INSERT INTO cloud_images(machine_id,state_json) VALUES(?,?) ON CONFLICT(machine_id) DO UPDATE SET state_json=excluded.state_json', state.machineId, JSON.stringify(state));
      this.changes.mark('cloud-images');
    });
    this.changes.wake();
    this.ctx.waitUntil(this.armImageDeadlines());
    if (stuckBefore !== (state.operation?.error != null)) this.ctx.waitUntil(needsYouChanged(this.env));
    return state;
  }

  async cloudImageDefault(): Promise<CloudImageChoice> {
    const row = this.ctx.storage.sql.exec<{ choice_json: string }>('SELECT choice_json FROM cloud_image_default WHERE singleton=1').toArray()[0];
    if (row) return cloudImageChoiceSchema.parse(JSON.parse(row.choice_json));
    if (this.imageDefaultRun) return this.imageDefaultRun;
    if (this.imageDefaultInitialization) return this.imageDefaultInitialization;
    const run = (async () => {
      const choice = await resolveCloudImage(this.env, { kind: 'platform-default' });
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO cloud_image_default(singleton,choice_json) VALUES(1,?)', JSON.stringify(choice));
      const pinned = this.ctx.storage.sql.exec<{ choice_json: string }>('SELECT choice_json FROM cloud_image_default WHERE singleton=1').toArray()[0]!;
      return cloudImageChoiceSchema.parse(JSON.parse(pinned.choice_json));
    })();
    // Initialization must not lock out an explicit selection. INSERT OR IGNORE above
    // preserves a verified selection that commits while the platform lookup is pending.
    this.imageDefaultInitialization = run;
    try { return await run; } finally { this.imageDefaultInitialization = null; }
  }

  async setCloudImageDefault(input: CloudImageSelection): Promise<CloudImageChoice> {
    if (this.imageDefaultRun) throw new Error('An update of the team’s image default is already in progress');
    const selection = cloudImageSelectionSchema.parse(input);
    const run = (async () => {
      const choice = await resolveCloudImage(this.env, selection);
      await prepareCloudImage(this.env, choice.image);
      this.ctx.storage.sql.exec('INSERT INTO cloud_image_default(singleton,choice_json) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET choice_json=excluded.choice_json', JSON.stringify(choice));
      return choice;
    })();
    this.imageDefaultRun = run;
    try { return await run; } finally { this.imageDefaultRun = null; }
  }

  startCloudImage(input: { userId: string; machineId: string; operationId: string; selection: CloudImageSelection }): CloudImageState {
    if (input.userId !== this.env.ACCOUNT_ID) throw new Error('Cloud image operation belongs to another team');
    const operationId = z.string().uuid().parse(input.operationId);
    const selection = cloudImageSelectionSchema.parse(input.selection);
    const machine = this.storedMachine(input.machineId);
    if (!machine || machine.provider !== 'cloudflare-sandbox') throw new Error('No such cloud machine is on this team');
    if (this.hasPendingSandbox(machine.id)) throw new Error('Finish sandbox provisioning before changing its image');
    const existing = this.cloudImage(machine.id);
    if (existing?.operation?.id === operationId) {
      if (JSON.stringify(existing.selection) !== JSON.stringify(selection)) throw new Error('Operation id is already bound to another image');
      return existing;
    }
    if (this.ctx.storage.sql.exec('SELECT operation_id FROM cloud_image_operation_ids WHERE operation_id=?', operationId).toArray().length) throw new Error('Image operation id has already been used; it cannot select another machine or supersede a newer operation');
    if (cloudImageOperationActive(existing)) throw new Error('Recover or cancel the active image operation first');
    if (machine.operationId || machine.desiredState !== 'online' || machine.state !== 'online') throw new Error('Start the cloud machine and finish its lifecycle operation before changing its image');
    const now = Date.now();
    const state = this.saveCloudImage({ machineId: machine.id, currentImage: existing?.currentImage ?? null, desiredImage: selection.kind === 'custom' ? selection.image : null, selection, operation: { id: operationId, phase: 'staging', barrier: false, error: null, startedAt: now, updatedAt: now, resumeSpaceIds: [] } });
    this.launchCloudImage(state);
    return state;
  }

  retryCloudImage(input: { userId: string; machineId: string; operationId: string; cancel?: boolean }): CloudImageState {
    if (input.userId !== this.env.ACCOUNT_ID) throw new Error('Cloud image operation belongs to another team');
    const state = this.cloudImage(input.machineId);
    if (!this.storedMachine(input.machineId) || !state?.operation || state.operation.id !== input.operationId) throw new Error('Cloud image operation identity does not match this team’s machine');
    if (!cloudImageOperationActive(state)) return state;
    if (this.imageRuns.has(input.machineId)) {
      if (input.cancel) throw new Error('Image operation is running; wait for it to settle before cancelling');
      return state;
    }
    if (input.cancel) {
      if (!cloudImageOperationCancellable(state)) throw new Error('Image selection may already have changed; retry recovery instead of cancelling');
      if (state.operation.phase === 'staging') {
        state.operation.phase = 'cancelled';
        state.desiredImage = state.currentImage;
      } else state.operation.phase = 'cancelling';
    }
    state.operation.error = null;
    state.operation.updatedAt = Date.now();
    this.saveCloudImage(state);
    if (cloudImageOperationActive(state)) this.launchCloudImage(state);
    return state;
  }

  recoverCloudImage(input: { userId: string; machineId: string; operationId: string; recoveryOperationId: string; selection: CloudImageSelection; discardUncheckpointedCandidate?: boolean; approvedBy: string }): CloudImageState {
    if (input.userId !== this.env.ACCOUNT_ID) throw new Error('Cloud image operation belongs to another team');
    const recoveryId = z.string().uuid().parse(input.recoveryOperationId);
    const selection = cloudImageSelectionSchema.parse(input.selection);
    const discardApproval = input.discardUncheckpointedCandidate ? { deviceId: z.string().min(1).parse(input.approvedBy), at: Date.now() } : undefined;
    const state = this.cloudImage(input.machineId);
    if (!this.storedMachine(input.machineId) || !state?.operation) throw new Error('This team’s cloud machine has no image operation');
    if (state.operation.id === recoveryId) {
      if (state.operation.recoveryOf !== input.operationId || JSON.stringify(state.selection) !== JSON.stringify(selection) || !!state.operation.discardApproval !== !!discardApproval) throw new Error('Recovery id is already bound to another operation, image or consent');
      return state;
    }
    if (state.operation.id !== input.operationId || !cloudImageOperationActive(state) || cloudImageOperationCancellable(state)) throw new Error('This operation does not require alternate-image recovery');
    if (this.imageRuns.has(input.machineId)) throw new Error('Wait for the current image operation to settle before selecting a recovery image');
    if (this.ctx.storage.sql.exec('SELECT operation_id FROM cloud_image_operation_ids WHERE operation_id=?', recoveryId).toArray().length) throw new Error('Recovery operation id has already been used');
    const now = Date.now();
    const recovering = this.saveCloudImage({ ...state, selection, desiredImage: selection.kind === 'custom' ? selection.image : null, operation: { id: recoveryId, recoveryOf: input.operationId, discardApproval, phase: 'staging', barrier: true, error: null, startedAt: now, updatedAt: now, resumeSpaceIds: state.operation.resumeSpaceIds } });
    this.launchCloudImage(recovering);
    return recovering;
  }

  private launchCloudImage(state: CloudImageState): void {
    if (this.imageRuns.has(state.machineId)) return;
    const entry = { run: Promise.resolve(), current: true };
    // A run superseded at its deadline may still be awaiting the provider, but it can no longer commit.
    const store: CloudImageOperationStore = {
      saveCloudImage: (next) => { if (!entry.current) throw new Error('Image operation was superseded after missing its deadline'); return this.saveCloudImage(next); },
      putMachine: (machine) => { if (!entry.current) throw new Error('Image operation was superseded after missing its deadline'); return this.putMachine(machine); },
      listSpaces: () => this.listSpaces(),
      getMachine: (machineId) => this.storedMachine(machineId),
    };
    entry.run = runCloudImageOperation(this.env, store, state).finally(() => { if (this.imageRuns.get(state.machineId) === entry) this.imageRuns.delete(state.machineId); });
    this.imageRuns.set(state.machineId, entry);
    this.ctx.waitUntil(entry.run);
  }

  /** No progress for the deadline means the operation is hung. A cancellable one rolls back; an overdue
   * rollback, or one past the point of no cancellation, ends with its admission barrier released. */
  private async expireCloudImageOperations(now: number): Promise<void> {
    for (const state of this.listCloudImages()) {
      const operation = state.operation;
      if (!operation || !cloudImageOperationActive(state) || operation.updatedAt + CLOUD_IMAGE_OPERATION_DEADLINE_MS > now) continue;
      const hung = this.imageRuns.get(state.machineId);
      if (hung) {
        hung.current = false;
        this.imageRuns.delete(state.machineId);
      }
      if (operation.phase === 'checkpointing' && cloudImageOperationCancellable(state)) {
        this.launchCloudImage(this.writeCloudImage({ ...state, operation: { ...operation, phase: 'cancelling', updatedAt: now, error: 'Image operation stalled past its deadline; rolling back to the current image.' } }));
        continue;
      }
      const cancelled = operation.phase === 'staging' && !operation.recoveryOf;
      const error = cancelled ? 'Image operation stalled past its deadline and was cancelled.'
        : 'Image operation stalled past its deadline; its admission barrier was released. Workspaces resume from their last checkpoint; check this machine before relying on its image.';
      this.writeCloudImage({ ...state, desiredImage: state.currentImage, operation: { ...operation, phase: 'cancelled', barrier: false, updatedAt: now, error } });
      const machine = this.storedMachine(state.machineId);
      if (machine && !cancelled) this.saveMachine({ ...machine, state: 'error', lifecycleRevision: machine.lifecycleRevision + 1, operationId: null, error });
    }
    await this.armImageDeadlines();
  }

  hasPendingSandbox(machineId: string): boolean {
    validateId(machineId);
    return this.ctx.storage.sql.exec('SELECT machine_id FROM sandbox_enrollments WHERE machine_id=?', machineId).toArray().length > 0;
  }

  /** True once the provisioning lease is exhausted: the record stays visible in error and can only be destroyed. */
  abandonedSandbox(machineId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT machine_id FROM sandbox_provisioning WHERE machine_id=? AND phase<>'provisioning'", machineId).toArray().length > 0;
  }

  /** Atomic with the insert that follows it: both run in one synchronous Durable Object turn. */
  assertCloudMachineCapacity(): void {
    if (this.storedMachines().filter(machine => machine.provider === 'cloudflare-sandbox').length >= CLOUD_MACHINE_LIMIT) {
      throw new Error(`This team already has ${CLOUD_MACHINE_LIMIT} cloud machines, the maximum. Destroy one before creating another.`);
    }
  }

  beginSandboxProvisioning(input: SandboxEnrollment): FleetMachineDefinition {
    if (input.userId !== this.env.ACCOUNT_ID) throw new Error('Machine belongs to another team');
    if (!/^sandbox-[a-z0-9-]{1,64}$/u.test(input.machineId) || input.environment.GITSPACE_MACHINE_ID !== input.machineId || input.environment.GITSPACE_USER_ID !== input.userId) throw new Error('Sandbox enrollment identity is invalid');
    if (this.storedMachine(input.machineId) || this.wasMachineDestroyed(input.machineId)) throw new Error('Sandbox identity has already been allocated');
    const choice = cloudImageChoiceSchema.parse(input.choice);
    const machine: FleetMachineDefinition = {
      id: input.machineId, label: `Cloudflare ${input.machineId.slice('sandbox-'.length)}`,
      state: 'provisioning', rpcEndpoint: null, kind: 'sandbox', provider: 'cloudflare-sandbox',
      notes: 'Provisioning Cloudflare Sandbox machine runtime.', desiredState: 'online',
      lifecycleRevision: 1, operationId: crypto.randomUUID(), error: null,
    };
    this.ctx.storage.transactionSync(() => {
      this.assertCloudMachineCapacity();
      // The only durable copy of private enrollment belongs to this tenant, never
      // a fleet snapshot, event, image record, or platform resource definition.
      this.ctx.storage.sql.exec('INSERT INTO sandbox_enrollments(machine_id,enrollment_json) VALUES(?,?)', machine.id, JSON.stringify({ ...input, choice }));
      this.ctx.storage.sql.exec("INSERT INTO sandbox_provisioning(machine_id,attempts,deadline_at,phase) VALUES(?,1,?,'provisioning')", machine.id, Date.now() + SANDBOX_PROVISIONING_ATTEMPT_MS);
      this.writeCloudImage({ machineId: machine.id, selection: choice.kind === 'custom' ? choice : { kind: 'platform-default' }, currentImage: null, desiredImage: choice.image, operation: null });
      this.saveMachine(machine);
    });
    this.ctx.waitUntil(this.armProvisioning());
    this.launchSandboxProvisioning(machine.id);
    return machine;
  }

  resumeSandboxProvisioning(userId: string, machineId: string): FleetMachineDefinition | null {
    if (userId !== this.env.ACCOUNT_ID) throw new Error('Machine belongs to another team');
    if (this.abandonedSandbox(machineId)) throw new Error(SANDBOX_ABANDONED);
    if (!this.hasPendingSandbox(machineId)) return null;
    const current = this.storedMachine(machineId);
    if (!current || current.desiredState !== 'online') throw new Error('Sandbox provisioning is no longer active');
    if (this.provisioningRuns.has(machineId)) return current;
    // An explicit Start is a new decision with a fresh attempt budget.
    const machine = this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT INTO sandbox_provisioning(machine_id,attempts,deadline_at,phase) VALUES(?,1,?,'provisioning') ON CONFLICT(machine_id) DO UPDATE SET attempts=1,deadline_at=excluded.deadline_at", machineId, Date.now() + SANDBOX_PROVISIONING_ATTEMPT_MS);
      return this.saveMachine({ ...current, state: 'provisioning', lifecycleRevision: current.lifecycleRevision + 1, operationId: crypto.randomUUID(), error: null });
    });
    this.ctx.waitUntil(this.armProvisioning());
    this.launchSandboxProvisioning(machineId);
    return machine;
  }

  private launchSandboxProvisioning(machineId: string): void {
    if (this.provisioningRuns.has(machineId)) return;
    const run: Promise<void> = this.runSandboxProvisioning(machineId).finally(() => { if (this.provisioningRuns.get(machineId) === run) this.provisioningRuns.delete(machineId); });
    this.provisioningRuns.set(machineId, run);
    this.ctx.waitUntil(run);
  }

  /** An attempt that missed its deadline is fenced by a new operation id (a hung run can no longer
   * commit) and retried; an exhausted lease destroys the sandbox. */
  private async expireProvisioningLeases(now: number): Promise<void> {
    for (const lease of this.ctx.storage.sql.exec<{ machine_id: string; attempts: number; phase: string }>("SELECT machine_id,attempts,phase FROM sandbox_provisioning WHERE phase IN ('provisioning','releasing') AND deadline_at<=?", now).toArray()) {
      const current = this.storedMachine(lease.machine_id);
      if (lease.phase === 'releasing') {
        await this.releaseSandbox(lease.machine_id);
      } else if (!current || current.desiredState !== 'online' || !this.hasPendingSandbox(lease.machine_id)) {
        this.ctx.storage.sql.exec('DELETE FROM sandbox_provisioning WHERE machine_id=?', lease.machine_id);
      } else if (lease.attempts >= SANDBOX_PROVISIONING_ATTEMPTS) {
        await this.releaseSandbox(lease.machine_id);
      } else {
        this.provisioningRuns.delete(lease.machine_id);
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec('UPDATE sandbox_provisioning SET attempts=attempts+1,deadline_at=? WHERE machine_id=?', now + SANDBOX_PROVISIONING_ATTEMPT_MS, lease.machine_id);
          this.saveMachine({ ...current, state: 'provisioning', lifecycleRevision: current.lifecycleRevision + 1, operationId: crypto.randomUUID(), error: null });
        });
        this.launchSandboxProvisioning(lease.machine_id);
      }
    }
    await this.armProvisioning();
  }

  private async failSandboxAttempt(machineId: string): Promise<void> {
    const attempts = this.ctx.storage.sql.exec<{ attempts: number }>("SELECT attempts FROM sandbox_provisioning WHERE machine_id=? AND phase='provisioning'", machineId).toArray()[0]?.attempts ?? SANDBOX_PROVISIONING_ATTEMPTS;
    if (attempts >= SANDBOX_PROVISIONING_ATTEMPTS) return this.releaseSandbox(machineId);
    const current = this.storedMachine(machineId)!;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('UPDATE sandbox_provisioning SET deadline_at=? WHERE machine_id=?', Date.now() + SANDBOX_PROVISIONING_RETRY_DELAY_MS, machineId);
      this.saveMachine({ ...current, state: 'error', lifecycleRevision: current.lifecycleRevision + 1, operationId: null, error: `Sandbox provisioning attempt ${attempts} of ${SANDBOX_PROVISIONING_ATTEMPTS} failed; retrying automatically. Start retries now with its retained enrollment.` });
    });
    await this.armProvisioning();
  }

  /** Fences the enrollment first, then revokes the machine credential and destroys the provider sandbox.
   * A failed destroy stays 'releasing' and the lease alarm retries it. */
  private async releaseSandbox(machineId: string): Promise<void> {
    this.provisioningRuns.delete(machineId);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM sandbox_enrollments WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec("UPDATE sandbox_provisioning SET phase='releasing',deadline_at=? WHERE machine_id=?", Date.now() + SANDBOX_PROVISIONING_RETRY_DELAY_MS, machineId);
      const current = this.storedMachine(machineId);
      if (current) this.saveMachine({ ...current, state: 'error', desiredState: 'offline', lifecycleRevision: current.lifecycleRevision + 1, operationId: null, error: `Sandbox provisioning failed after ${SANDBOX_PROVISIONING_ATTEMPTS} attempts; destroying its cloud machine so it cannot keep billing.` });
    });
    try {
      await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).removeManagedDevice(machineId);
      await controlCloudflareSandboxMachine({ env: this.env, userId: this.env.ACCOUNT_ID, machineId, action: 'destroy' });
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("UPDATE sandbox_provisioning SET phase='released' WHERE machine_id=?", machineId);
        const released = this.storedMachine(machineId);
        if (released) this.saveMachine({ ...released, lifecycleRevision: released.lifecycleRevision + 1, error: SANDBOX_ABANDONED });
      });
    } catch (error) {
      // Provider failures may echo enrollment; record only the error class.
      console.error(JSON.stringify({ event: 'sandbox_release_failed', machineId, errorName: error instanceof Error ? error.name : 'UnknownError' }));
    }
    await this.armProvisioning();
  }

  private async runSandboxProvisioning(machineId: string): Promise<void> {
    const row = this.ctx.storage.sql.exec<{ enrollment_json: string }>('SELECT enrollment_json FROM sandbox_enrollments WHERE machine_id=?', machineId).toArray()[0];
    if (!row) return;
    const enrollment = JSON.parse(row.enrollment_json) as SandboxEnrollment;
    const operationId = this.storedMachine(machineId)?.operationId;
    const active = () => this.hasPendingSandbox(machineId) && this.storedMachine(machineId)?.operationId === operationId;
    try {
      await prepareCloudImage(this.env, enrollment.choice.image);
      if (!active()) return;
      let machine: FleetMachineDefinition | null;
      try {
        machine = await createCloudflareSandboxMachine({ env: this.env, userId: enrollment.userId, machineId, image: enrollment.choice.image, environment: enrollment.environment });
      } catch {
        if (!active()) return;
        // Creation may have been accepted even though its response was lost.
        // Observe once; an unready/unenrolled machine remains explicitly retryable.
        machine = await controlCloudflareSandboxMachine({ env: this.env, userId: enrollment.userId, machineId, action: 'status' });
      }
      if (!active()) return;
      // Enrollment acknowledges process start, not host readiness.
      if (machine?.state === 'offline') {
        machine = await controlCloudflareSandboxMachine({ env: this.env, userId: enrollment.userId, machineId, action: 'resume' });
        if (!active()) return;
      }
      const provider = cloudImageProviderStatusSchema.parse(await cloudImageProviderCall(this.env, `/v1/sandboxes/${encodeURIComponent(machineId)}/image/status`));
      if (!active()) return;
      if (!machine || machine.state !== 'online' || provider.image !== enrollment.choice.image || provider.prepared) throw new Error('Sandbox is not ready');
      const current = this.storedMachine(machineId)!;
      const rpcEndpoint = new URL(`/__sandbox/${encodeURIComponent(enrollment.userId)}/${encodeURIComponent(machineId)}/rpc`, enrollment.environment.GITSPACE_CONTROL_URL).toString();
      const lifecycleRevision = Math.max(current.lifecycleRevision, machine.lifecycleRevision) + 1;
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('DELETE FROM sandbox_enrollments WHERE machine_id=?', machineId);
        this.ctx.storage.sql.exec('DELETE FROM sandbox_provisioning WHERE machine_id=?', machineId);
        this.writeCloudImage({ ...this.cloudImage(machineId)!, currentImage: enrollment.choice.image });
        // Provider error/notes/labels are untrusted and may echo enrollment.
        this.saveMachine({ ...current, state: 'online', rpcEndpoint, notes: 'Managed Cloudflare Sandbox. Machine runtime ready.', lifecycleRevision, operationId: null, error: null });
      });
      await this.armProvisioning();
    } catch {
      if (!active()) return;
      await this.failSandboxAttempt(machineId);
    }
  }

  async listSpaces(): Promise<PortableSpaceDefinition[]> {
    const projects = await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).list();
    const definitions = await Promise.all(projects.map(async project => ({
      project,
      workspaces: await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${project.id}`).listWorkspaces(),
    })));
    return definitions.flatMap(({ project, workspaces }) => workspaces.map(workspace => ({
      projectId: project.id, projectName: project.name, repositoryReference: project.repositoryReference,
      baseBranch: project.baseBranch, spaceId: workspace.id, kind: workspace.kind,
      name: workspace.name, branch: workspace.branch, phase: workspace.phase,
    })));
  }

  /** Records that a workspace attaches this machine, before the attachment is written; the machine's relay presence
   * seeds the new attachment's `online`. */
  async attachMachineWorkspace(machineId: string, workspace: MachineWorkspace): Promise<{ connected: boolean }> {
    await this.confirmPresence(machineId);
    const machine = this.storedMachine(machineId);
    if (!machine || machine.desiredState === 'removed') throw new Error('Attachment target is not an enrolled machine of this team');
    const inserted = this.ctx.storage.sql.exec('INSERT OR IGNORE INTO machine_workspaces(machine_id,workspace_id,project_id) VALUES(?,?,?)', machineId, workspace.workspaceId, workspace.projectId).rowsWritten;
    if (inserted > 0) this.publishFleetDirectory();
    return { connected: this.presenceConnected(machineId) };
  }

  /** Takes the workspace off the machine's list, unless the workspace last wrote that the machine is attached
   * (`putMachineAssignments`): the detach of an older attachment, repeated late, leaves the one that replaced it.
   * `gone`: the workspace is archived or erased without writing its assignments again, so nothing is attached. */
  detachMachineWorkspace(machineId: string, workspaceId: string, gone = false): void {
    const deleted = this.ctx.storage.sql.exec(
      `DELETE FROM machine_workspaces WHERE machine_id=?1 AND workspace_id=?2 AND (?3 OR NOT EXISTS (
        SELECT 1 FROM machine_assignments WHERE machine_id=?1 AND workspace_id=?2 AND (record_json IS NULL OR json_array_length(record_json,'$.attachments')>0)))`,
      machineId, workspaceId, gone ? 1 : 0,
    ).rowsWritten;
    if (deleted > 0) this.publishFleetDirectory();
  }

  /** The workspaces holding a non-detached attachment of this machine: machine-wide assignment reads and presence
   * changes touch only these. */
  async machineWorkspaces(machineId: string): Promise<MachineWorkspace[]> {
    await this.indexMachineWorkspaces();
    return this.ctx.storage.sql.exec<{ project_id: string; workspace_id: string }>('SELECT project_id,workspace_id FROM machine_workspaces WHERE machine_id=? ORDER BY workspace_id', machineId).toArray()
      .map(row => ({ projectId: row.project_id, workspaceId: row.workspace_id }));
  }

  /** Whether the machine holds a non-detached attachment of the workspace, online or not: what the workspace last wrote
   * of its assignments (`putMachineAssignments`), else the index alone. */
  async machineAttached(machineId: string, workspaceId: string): Promise<boolean> {
    await this.indexMachineWorkspaces();
    const row = this.ctx.storage.sql.exec<{ attachments: number | null }>(
      "SELECT json_array_length(a.record_json,'$.attachments') AS attachments FROM machine_workspaces w LEFT JOIN machine_assignments a ON a.machine_id=w.machine_id AND a.workspace_id=w.workspace_id WHERE w.machine_id=? AND w.workspace_id=?", machineId, workspaceId,
    ).toArray()[0];
    return row !== undefined && row.attachments !== 0;
  }

  /** Whether the machine holds a non-detached attachment of any workspace of the project. */
  async machineInProject(machineId: string, projectId: string): Promise<boolean> {
    return (await this.projectMachines(projectId)).includes(machineId);
  }

  /** The machines holding a non-detached attachment of any workspace of the project. */
  async projectMachines(projectId: string): Promise<string[]> {
    await this.indexMachineWorkspaces();
    return this.ctx.storage.sql.exec<{ machine_id: string }>('SELECT DISTINCT machine_id FROM machine_workspaces WHERE project_id=? ORDER BY machine_id', projectId).toArray().map(row => row.machine_id);
  }

  /** Active workspace count per machine (`machine_workspaces`), plus a monotonic round-robin cursor that advances on
   * each read so equal-count machines take turns across concurrent or repeated automatic placements. */
  async placementLoad(): Promise<{ counts: Record<string, number>; cursor: number }> {
    await this.indexMachineWorkspaces();
    const counts: Record<string, number> = {};
    for (const row of this.ctx.storage.sql.exec<{ machine_id: string; count: number }>('SELECT machine_id, COUNT(*) AS count FROM machine_workspaces GROUP BY machine_id').toArray()) {
      counts[row.machine_id] = Number(row.count);
    }
    return { counts, cursor: this.placementCursor++ };
  }

  /** A workspace's assignments of each machine it holds attachments of (`MachineWorkspaceAssignments`); `null` when it
   * could not compute them, which machine-wide reads report unavailable. A write carrying a lower workspace revision
   * than the stored one changes nothing. The machine's list (`machine_workspaces`) follows what is written: an attach and
   * a detach whose calls crossed leave it as the workspace is. */
  putMachineAssignments(workspace: MachineWorkspace, revision: number, machines: Record<string, MachineWorkspaceAssignments | null>): void {
    let relisted = 0;
    this.ctx.storage.transactionSync(() => {
      for (const [machineId, record] of Object.entries(machines)) {
        const written = this.ctx.storage.sql.exec(
          'INSERT INTO machine_assignments(machine_id,workspace_id,project_id,revision,record_json) VALUES(?,?,?,?,?) ON CONFLICT(machine_id,workspace_id) DO UPDATE SET project_id=excluded.project_id,revision=excluded.revision,record_json=excluded.record_json WHERE excluded.revision>revision',
          machineId, workspace.workspaceId, workspace.projectId, revision, record === null ? null : JSON.stringify(record),
        ).rowsWritten;
        if (written === 0) continue;
        relisted += record?.attachments.length === 0
          ? this.ctx.storage.sql.exec('DELETE FROM machine_workspaces WHERE machine_id=? AND workspace_id=?', machineId, workspace.workspaceId).rowsWritten
          : this.ctx.storage.sql.exec('INSERT OR IGNORE INTO machine_workspaces(machine_id,workspace_id,project_id) SELECT machine_id,?,? FROM fleet_machines WHERE machine_id=?', workspace.workspaceId, workspace.projectId, machineId).rowsWritten;
      }
    });
    if (relisted > 0) this.publishFleetDirectory();
  }

  /** Records what someone asked this machine to do, before the machine hears of it. `release`: the only release a launch
   * may be for, when it is known already. */
  beginMachineTask(machineId: string, task: MachineTask, release: string | null = null): void {
    const now = Date.now();
    this.ctx.storage.sql.exec('DELETE FROM machine_tasks WHERE expires_at<=?', now);
    this.ctx.storage.sql.exec(
      'INSERT INTO machine_tasks(machine_id,kind,project_id,ref,asked_at,expires_at,release_sha) VALUES(?,?,?,?,?,?,?) ON CONFLICT(machine_id,kind,project_id,ref) DO UPDATE SET expires_at=excluded.expires_at',
      machineId, task.kind, task.projectId ?? '', task.ref, now, now + MACHINE_TASK_MS[task.kind], release,
    );
  }

  endMachineTask(machineId: string, task: MachineTask): void {
    this.ctx.storage.sql.exec('DELETE FROM machine_tasks WHERE machine_id=? AND kind=? AND project_id=? AND ref=?', machineId, task.kind, task.projectId ?? '', task.ref);
  }

  /** Gives a request the id its machine answered it with, which later reports and reads of the work name. */
  nameMachineTask(machineId: string, task: MachineTask, ref: string): void {
    this.ctx.storage.sql.exec('UPDATE OR REPLACE machine_tasks SET ref=? WHERE machine_id=? AND kind=? AND project_id=? AND ref=?', ref, machineId, task.kind, task.projectId ?? '', task.ref);
  }

  /** Whether the machine was asked for a launch that may be of `sha`. The first release named takes the request: it is
   * for no other after that. */
  claimMachineLaunch(machineId: string, sha: string): boolean {
    return this.ctx.storage.sql.exec(
      `UPDATE machine_tasks SET release_sha=?1 WHERE rowid=(
        SELECT rowid FROM machine_tasks WHERE machine_id=?2 AND kind='launch' AND expires_at>?3 AND (release_sha IS NULL OR release_sha=?1) ORDER BY release_sha IS NULL, asked_at LIMIT 1) RETURNING ref`,
      sha, machineId, Date.now(),
    ).toArray().length > 0;
  }

  /** Ends the launches asked of the machine before its process that started at `startedAt`: they ended with the old one. */
  endMachineLaunchesBefore(machineId: string, startedAt: number): void {
    this.ctx.storage.sql.exec("DELETE FROM machine_tasks WHERE machine_id=? AND kind='launch' AND asked_at<?", machineId, startedAt);
  }

  /** The retired checkouts the machine just asked about, whose cleaning up reads their environment
   * (`SpaceAuthorityDO.releasedLifecycleState`). They replace those of its last ask: it asks about every checkout it still
   * has, so one it removed ends here. */
  beginMachineCleanups(machineId: string, checkouts: readonly MachineWorkspace[]): void {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM machine_tasks WHERE machine_id=? AND kind='cleanup'", machineId);
      for (const { projectId, workspaceId } of checkouts) {
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO machine_tasks(machine_id,kind,project_id,ref,asked_at,expires_at) VALUES(?,'cleanup',?,?,?,?)", machineId, projectId, workspaceId, now, now + MACHINE_CLEANUP_MS);
      }
    });
  }

  /** Whether the machine is cleaning up a checkout of the project, or of its `workspaceId` when one is named. */
  machineCleaning(machineId: string, projectId: string, workspaceId: string | null): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM machine_tasks WHERE machine_id=?1 AND kind='cleanup' AND project_id=?2 AND (?3 IS NULL OR ref=?3) AND expires_at>?4 LIMIT 1", machineId, projectId, workspaceId, Date.now()).toArray().length > 0;
  }

  /** The machine-wide assignments: every attachment of the machine in the workspaces the index holds for it, answered
   * from what those workspaces wrote here (`putMachineAssignments`), never by reading a workspace object. A workspace
   * that has written nothing yet (its attachments predate these records) is reported unavailable, so the machine keeps
   * its attachments there, and is asked once in the background to write them. */
  async machineAssignments(machineId: string) {
    const machine = this.storedMachine(machineId);
    if (!machine || machine.desiredState === 'removed') throw new Error('Attachment target is not an enrolled machine of this team');
    await this.indexMachineWorkspaces();
    const rows = this.ctx.storage.sql.exec<{ project_id: string; workspace_id: string; recorded: number; record_json: string | null }>(
      'SELECT w.project_id,w.workspace_id,a.workspace_id IS NOT NULL AS recorded,a.record_json FROM machine_workspaces w LEFT JOIN machine_assignments a ON a.machine_id=w.machine_id AND a.workspace_id=w.workspace_id WHERE w.machine_id=? ORDER BY w.workspace_id',
      machineId,
    ).toArray();
    const offered = machineCapabilities((await accountObject(this.env.TENANT_RELEASES, this.env.ACCOUNT_ID).machineReports())[machineId]);
    const vault = accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID);
    const unavailable: string[] = [];
    const listed: Array<MachineWorkspaceAssignments['attachments'][number] & Pick<MachineWorkspaceAssignments, 'source' | 'checkpoint'>> = [];
    for (const row of rows) {
      const workspace = { projectId: row.project_id, workspaceId: row.workspace_id };
      if (!row.recorded) this.requestAssignments(machineId, workspace, true);
      if (row.record_json === null) { unavailable.push(row.workspace_id); continue; }
      const { attachments, source, checkpoint } = MachineWorkspaceAssignmentsSchema.parse(JSON.parse(row.record_json));
      // A workspace whose layout this machine cannot check out assigns it nothing.
      if (source?.repositories && !layoutNeeds(source.repositories).every(need => offered.includes(need))) continue;
      let outdated = false;
      for (const { attachment, sealedSecret } of attachments) {
        const capabilities = assignedCapabilities(offered, attachment.capabilities);
        outdated ||= JSON.stringify(capabilities) !== JSON.stringify(attachment.capabilities);
        listed.push({ attachment: { ...attachment, capabilities }, sealedSecret, source, checkpoint });
      }
      // The workspace stores the capabilities the machine offers now from its own read, as the machine's reads did.
      if (outdated) this.requestAssignments(machineId, workspace, false);
    }
    const assignments = await Promise.all(listed.map(async ({ attachment, sealedSecret, source, checkpoint }) => ({
      grant: { attachment, executionSecret: await vault.openRuntimeGrant(sealedSecret, attachment) }, source, checkpoint,
    })));
    return { assignments, unavailable };
  }

  /** Asks a workspace in the background, one request at a time, for its own assignments of the machine
   * (`runtimeAssignments`): that read stores the capabilities the machine offers now and writes its assignments here.
   * `backfill`: the workspace had written none; one with none is recorded as holding none, and the machine is told to
   * read again. */
  private requestAssignments(machineId: string, workspace: MachineWorkspace, backfill: boolean): void {
    const key = `${machineId}:${workspace.workspaceId}`;
    if (this.assignmentRequests.has(key)) return;
    const request = (async () => {
      const { assignments } = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspace.workspaceId}`).runtimeAssignments({ ...workspace, machineId });
      if (!backfill) return;
      // Revision 0 is below every write of the workspace.
      if (assignments.length === 0) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO machine_assignments(machine_id,workspace_id,project_id,revision,record_json) VALUES(?,?,?,0,?)', machineId, workspace.workspaceId, workspace.projectId, JSON.stringify({ attachments: [], source: null, checkpoint: null }));
      await notifyMachines(this.env, [machineId], ['assignments']);
    })().catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'machine_assignments_request_failed', machineId, workspaceId: workspace.workspaceId, message: error instanceof Error ? error.message : String(error) }));
    }).finally(() => this.assignmentRequests.delete(key));
    this.assignmentRequests.set(key, request);
    this.ctx.waitUntil(request);
  }

  /** The relay's view of the machine's connection. A paired computer's fleet state follows it; cloud machine states
   * stay provider-owned. Returns the workspaces whose attachments must learn it. */
  async machinePresence(machineId: string, connected: boolean): Promise<MachineWorkspace[]> {
    validateId(machineId);
    this.presenceConfirmedAt.set(machineId, Date.now());
    this.ctx.storage.sql.exec('INSERT INTO machine_presence(machine_id,connected) VALUES(?,?) ON CONFLICT(machine_id) DO UPDATE SET connected=excluded.connected WHERE connected<>excluded.connected', machineId, connected ? 1 : 0);
    const machine = this.storedMachine(machineId);
    if (machine?.provider === 'physical' && machine.desiredState !== 'removed' && (machine.state === 'online' || machine.state === 'offline')) {
      this.saveMachine({ ...machine, state: connected ? 'online' : 'offline' });
    }
    return this.machineWorkspaces(machineId);
  }

  /** Whether the machine's relay connection was last reported up. */
  private presenceConnected(machineId: string): boolean {
    return this.ctx.storage.sql.exec<{ connected: number }>('SELECT connected FROM machine_presence WHERE machine_id=?', machineId).toArray()[0]?.connected === 1;
  }

  /** Before presence is read: the relay reports offline any machine reported connected (all, or `machineId`) whose
   * heartbeat lapsed, which updates its state here before the read returns. Coalesced per machine with a short TTL and
   * bounded read wait so concurrent reads never pile up to the DO in-flight limit or deadlock on RELAY->Fleet callbacks. */
  private async confirmPresence(machineId: string | null): Promise<void> {
    const now = Date.now();
    const connected = this.ctx.storage.sql.exec<{ machine_id: string }>('SELECT machine_id FROM machine_presence WHERE connected=1').toArray().map(row => row.machine_id);
    const targets = (machineId === null ? connected : connected.filter(id => id === machineId))
      .filter(id => now - (this.presenceConfirmedAt.get(id) ?? 0) >= 1_000);
    if (targets.length === 0) return;
    const runs = targets.map(id => {
      let run = this.presenceConfirmInFlight.get(id);
      if (!run) {
        run = confirmMachinePresence(this.env, [id]).finally(() => {
          this.presenceConfirmedAt.set(id, Date.now());
          if (this.presenceConfirmInFlight.get(id) === run) this.presenceConfirmInFlight.delete(id);
        });
        this.presenceConfirmInFlight.set(id, run);
        this.ctx.waitUntil(run.catch(() => {}));
      }
      return run;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(runs),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 2_000); }),
    ]).finally(() => clearTimeout(timer));
  }
  /** Whether the machine's relay connection is up now. */
  async machineConnected(machineId: string): Promise<boolean> {
    await this.confirmPresence(machineId);
    return this.presenceConnected(machineId);
  }

  async getMachine(machineId: string): Promise<FleetMachineDefinition | null> {
    validateId(machineId);
    await this.confirmPresence(machineId);
    const machine = this.storedMachine(machineId);
    return machine ? this.withTelemetry(machine) : null;
  }

  async listMachines(): Promise<FleetMachineDefinition[]> {
    await this.confirmPresence(null);
    return this.storedMachines().map((machine) => this.withTelemetry(machine));
  }

  /** Records a live CPU/memory/disk sample strictly in memory (zero SQLite writes). */
  recordMachineTelemetry(machineId: string, rawSample: MachineTelemetrySample): void {
    validateId(machineId);
    const sample = machineTelemetrySampleSchema.parse(rawSample);
    const prior = this.machineTelemetry.get(machineId);
    const history = [...(prior?.history ?? []), sample.cpu.percent].slice(-20);
    this.machineTelemetry.set(machineId, { current: sample, history });
  }

  private withTelemetry(machine: FleetMachineDefinition): FleetMachineDefinition {
    const entry = this.machineTelemetry.get(machine.id);
    if (!entry) return machine;
    const telemetry: MachineTelemetry = { ...entry.current, loadHistory: entry.history };
    return { ...machine, telemetry };
  }

  /** One-time migration: attachments written before the index existed are indexed from every workspace once. A
   * workspace that cannot be read leaves the index incomplete, so readers fail instead of missing an attachment. */
  private indexMachineWorkspaces(): Promise<void> {
    this.workspaceIndexing ??= (async () => {
      if (await this.ctx.storage.get(MACHINE_WORKSPACE_INDEX) === true) return;
      let complete = true;
      for (const space of await this.listSpaces()) {
        try {
          for (const machineId of await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${space.spaceId}`).runtimeAttachedMachines()) {
            this.ctx.storage.sql.exec('INSERT OR IGNORE INTO machine_workspaces(machine_id,workspace_id,project_id) VALUES(?,?,?)', machineId, space.spaceId, space.projectId);
          }
        } catch (error) {
          complete = false;
          console.error(JSON.stringify({ event: 'machine_workspace_index_failed', workspaceId: space.spaceId, message: error instanceof Error ? error.message : String(error) }));
        }
      }
      if (!complete) throw new Error('Machine workspace index is incomplete; retry shortly');
      await this.ctx.storage.put(MACHINE_WORKSPACE_INDEX, true);
    })().finally(() => { this.workspaceIndexing = null; });
    return this.workspaceIndexing;
  }

  /** The legacy placements naming `machineId` as holder, read only from the workspaces the placement index holds for
   * it (`indexMachinePlacements`, completed first). A row whose workspace no longer names the machine is dropped.
   * Throws when the index cannot be completed, naming the workspaces it could not read, or a placement cannot be read. */
  async machinePlacements(machineId: string): Promise<SpaceAuthorityRecord[]> {
    validateId(machineId);
    const index = await this.indexMachinePlacements(null);
    if (!index.complete) {
      const unread = index.failed.map(workspace => `${workspace.name ?? workspace.workspaceId}: ${workspace.reason.slice(0, 300)}`).join('; ');
      throw new Error(`Machine placement index is incomplete${unread ? ` (could not read ${unread})` : ''}; retry shortly`);
    }
    const rows = this.ctx.storage.sql.exec<{ project_id: string; workspace_id: string }>('SELECT project_id,workspace_id FROM machine_placements WHERE machine_id=? ORDER BY workspace_id', machineId).toArray();
    const placements = await visitBounded(rows, row => accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${row.workspace_id}`).get());
    const held: SpaceAuthorityRecord[] = [];
    rows.forEach((row, index) => {
      const placement = placements[index];
      if (placement?.machineId === machineId) held.push(placement);
      else this.ctx.storage.sql.exec('DELETE FROM machine_placements WHERE machine_id=? AND workspace_id=?', machineId, row.workspace_id);
    });
    return held;
  }

  /** One-time index of legacy placements: each workspace whose placement names a machine as holder. The account writes
   * a placement only to close it (`SpaceAuthorityDO.discardStoppedLocalWork`, `recoverStoppedImage`), which clears its
   * holder, so once every workspace listed when the index began has been read the index holds every placement with a
   * holder; a workspace created later has none. The first call lists the account's workspaces into
   * `machine_placement_reads`; each call reads `limit` of them (all when null), `visitBounded`, the ones failed least
   * often first. A workspace whose read fails stays listed with its failure counted, unless the account no longer lists
   * it (`listSpaces`, asked again after a failed read): a deleted workspace holds no placement, so it leaves the list.
   * Calls run one at a time. Answers whether the index is built, whether this call took any workspace off the list,
   * how many remain, and the listed workspaces whose read failed in this call. */
  private indexMachinePlacements(limit: number | null): Promise<PlacementIndexProgress> {
    const run = this.placementIndexing.then(async (): Promise<PlacementIndexProgress> => {
      const stored = await this.ctx.storage.get(MACHINE_PLACEMENT_INDEX);
      if (stored === true) return { complete: true, progressed: false, remaining: 0, failed: [] };
      if (stored !== 'listed') {
        const spaces = await this.listSpaces();
        this.ctx.storage.transactionSync(() => {
          for (const space of spaces) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO machine_placement_reads(workspace_id,project_id,failures) VALUES(?,?,0)', space.spaceId, space.projectId);
        });
        await this.ctx.storage.put(MACHINE_PLACEMENT_INDEX, 'listed');
      }
      const batch = this.ctx.storage.sql.exec<{ workspace_id: string; project_id: string; failures: number }>('SELECT workspace_id,project_id,failures FROM machine_placement_reads ORDER BY failures,workspace_id LIMIT ?', limit ?? -1).toArray();
      const reasons = await visitBounded(batch, async (row): Promise<string | null> => {
        try {
          const placement = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${row.workspace_id}`).get();
          this.ctx.storage.transactionSync(() => {
            if (placement?.machineId) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO machine_placements(machine_id,workspace_id,project_id) VALUES(?,?,?)', placement.machineId, row.workspace_id, row.project_id);
            this.ctx.storage.sql.exec('DELETE FROM machine_placement_reads WHERE workspace_id=?', row.workspace_id);
          });
          return null;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          console.error(JSON.stringify({ event: 'machine_placement_index_failed', workspaceId: row.workspace_id, message: reason }));
          return reason;
        }
      });
      const unread = batch.flatMap((row, index) => {
        const reason = reasons[index];
        return typeof reason === 'string' ? [{ row, reason }] : [];
      });
      const listed = unread.length === 0 ? null : await this.listSpaces().catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'machine_placement_index_listing_failed', message: error instanceof Error ? error.message : String(error) }));
        return null;
      });
      const failed: UnreadWorkspace[] = [];
      this.ctx.storage.transactionSync(() => {
        for (const { row, reason } of unread) {
          const space = listed?.find(item => item.spaceId === row.workspace_id);
          if (listed && !space) {
            this.ctx.storage.sql.exec('DELETE FROM machine_placement_reads WHERE workspace_id=?', row.workspace_id);
          } else {
            this.ctx.storage.sql.exec('UPDATE machine_placement_reads SET failures=failures+1 WHERE workspace_id=?', row.workspace_id);
            failed.push({ workspaceId: row.workspace_id, name: space?.name ?? null, failures: row.failures + 1, reason });
          }
        }
      });
      const remaining = this.ctx.storage.sql.exec<{ remaining: number }>('SELECT COUNT(*) AS remaining FROM machine_placement_reads').one().remaining;
      if (remaining === 0) await this.ctx.storage.put(MACHINE_PLACEMENT_INDEX, true);
      return { complete: remaining === 0, progressed: failed.length < batch.length, remaining, failed };
    });
    this.placementIndexing = run.then(() => undefined, () => undefined);
    return run;
  }

  putMachine(input: FleetMachineDefinition): FleetMachineDefinition {
    const current = this.storedMachine(input.id);
    if (this.wasMachineDestroyed(input.id)) throw new Error('Machine has been destroyed');
    if (current?.desiredState === 'removed' && input.desiredState !== 'removed') throw new Error('Machine is being destroyed');
    if (this.hasPendingSandbox(input.id)) {
      if (input.desiredState === 'removed') {
        // Fence every suspended provisioning continuation before a provider
        // destroy can run; Start must never retrieve these credentials again.
        return this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec('DELETE FROM sandbox_enrollments WHERE machine_id=?', input.id);
          return this.saveMachine(input);
        });
      }
      if (input.desiredState !== 'online' || input.operationId !== null && input.operationId !== current?.operationId) throw new Error('Finish sandbox provisioning before changing its lifecycle');
      // Runtime self-registration/status is not evidence that enrollment and its
      // selected image have been confirmed by the provisioning owner.
      return current!;
    }
    return this.saveMachine(input);
  }

  /** A previous-release machine's startup report. It describes what the machine observes; its state comes from relay
   * presence, and lifecycle intent, kind, provider and owner stay account-owned. Pairing and provisioning add machines,
   * so a report from one the catalog doesn't hold is refused: recorded here, it would be nobody's own and so the team's. */
  reportMachine(input: FleetMachineDefinition): FleetMachineDefinition {
    const current = this.storedMachine(input.id);
    if (!current) throw new Error('This computer is not one of the team’s machines. Pair it again from Settings › Machines.');
    return this.putMachine({ ...current, label: input.label, rpcEndpoint: input.rpcEndpoint, notes: input.notes });
  }

  /** Gives a machine to `owner`, a principal of the account, or to the team (null). */
  setMachineOwner(machineId: string, owner: string | null): FleetMachineDefinition {
    const current = this.storedMachine(machineId);
    if (!current) throw new Error('Machine does not exist');
    const { owner: _previous, ...machine } = current;
    return this.putMachine(owner === null ? machine : { ...machine, owner });
  }

  /** What people set for the commands on a machine. Not in its record: an earlier release refuses a record with a field it
   * doesn't know, and then lists no machine at all. */
  machineCommands(machineId: string): MachineCommandSettings {
    validateId(machineId);
    const row = this.ctx.storage.sql.exec<{ settings_json: string }>('SELECT settings_json FROM machine_commands WHERE machine_id=?', machineId).toArray()[0];
    return machineCommandSettingsSchema.parse(row === undefined ? {} : JSON.parse(row.settings_json));
  }
  setMachineCommands(machineId: string, change: Partial<MachineCommandSettings>): MachineCommandSettings {
    if (!this.storedMachine(machineId)) throw new Error('Machine does not exist');
    const next = { ...this.machineCommands(machineId), ...change };
    this.ctx.storage.sql.exec('INSERT INTO machine_commands(machine_id,settings_json) VALUES(?,?) ON CONFLICT(machine_id) DO UPDATE SET settings_json=excluded.settings_json', machineId, JSON.stringify(next));
    return next;
  }

  /** What people set for the commands of a project's workspaces. Not in the project's record, for the same reason. */
  projectCommands(projectId: string): ProjectCommandSettings {
    const row = this.ctx.storage.sql.exec<{ settings_json: string }>('SELECT settings_json FROM project_commands WHERE project_id=?', projectId).toArray()[0];
    return projectCommandSettingsSchema.parse(row === undefined ? {} : JSON.parse(row.settings_json));
  }
  setProjectCommands(projectId: string, change: ProjectCommandSettings): ProjectCommandSettings {
    const next = { ...this.projectCommands(projectId), ...change };
    this.ctx.storage.sql.exec('INSERT INTO project_commands(project_id,settings_json) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET settings_json=excluded.settings_json', projectId, JSON.stringify(next));
    return next;
  }
  /** A deleted project's settings go with it. */
  forgetProjectCommands(projectId: string): void { this.ctx.storage.sql.exec('DELETE FROM project_commands WHERE project_id=?', projectId); }
  /** What `machineId` reads of both kinds of settings: of projects, only those it holds a workspace of. */
  async machineCommandsRead(machineId: string): Promise<MachineCommandsRead> {
    const held = new Set((await this.machineWorkspaces(machineId)).map(({ projectId }) => projectId));
    return { ...this.machineCommands(machineId), ownSandboxProjects: [...held].filter((projectId) => this.projectCommands(projectId).ownSandboxes === true) };
  }

  /** A cloud-issued destroy confirmation for a cloud machine whose runtime could not checkpoint. It is bound to the
   * machine and the exact owned-workspace scope, and expires; reissuing for an unchanged scope keeps the token. */
  issueForcedDiscard(machineId: string, workspaces: MachineDiscardScope[]): MachineDiscardConfirmation {
    const scope = JSON.stringify(z.array(machineDiscardScopeSchema).parse(workspaces));
    const now = Date.now();
    const issued = this.ctx.storage.sql.exec<{ token: string; workspaces_json: string; issued_at: number }>('SELECT token,workspaces_json,issued_at FROM forced_discards WHERE machine_id=?', machineId).toArray()[0];
    if (issued && issued.workspaces_json === scope && issued.issued_at + FORCED_DISCARD_TTL_MS > now) return { machineId, action: 'destroy', token: issued.token };
    const token = `cloud:${crypto.randomUUID()}`;
    this.ctx.storage.sql.exec('INSERT INTO forced_discards(machine_id,token,workspaces_json,issued_at) VALUES(?,?,?,?) ON CONFLICT(machine_id) DO UPDATE SET token=excluded.token,workspaces_json=excluded.workspaces_json,issued_at=excluded.issued_at', machineId, token, scope, now);
    return { machineId, action: 'destroy', token };
  }

  /** The workspace scope a still-valid cloud-issued confirmation covers, or null when it is not one. */
  forcedDiscardScope(confirmation: MachineDiscardConfirmation): MachineDiscardScope[] | null {
    const issued = this.ctx.storage.sql.exec<{ token: string; workspaces_json: string; issued_at: number }>('SELECT token,workspaces_json,issued_at FROM forced_discards WHERE machine_id=?', confirmation.machineId).toArray()[0];
    if (!issued || confirmation.action !== 'destroy' || issued.token !== confirmation.token || issued.issued_at + FORCED_DISCARD_TTL_MS <= Date.now()) return null;
    return z.array(machineDiscardScopeSchema).parse(JSON.parse(issued.workspaces_json));
  }

  private saveMachine(rawInput: FleetMachineDefinition): FleetMachineDefinition {
    const { telemetry: _telemetry, ...input } = rawInput;
    validateId(input.id);
    if (!input.label || !['provisioning', 'online', 'sleeping', 'offline', 'resuming', 'deleting', 'error'].includes(input.state) || !['online', 'offline', 'removed'].includes(input.desiredState) || !Number.isInteger(input.lifecycleRevision) || input.lifecycleRevision < 0 || !['physical', 'sandbox'].includes(input.kind) || !['physical', 'cloudflare-sandbox'].includes(input.provider) || input.notes.length > 4_000) throw new Error('Machine definition is invalid');
    if (input.rpcEndpoint !== null && !input.rpcEndpoint.startsWith('/')) new URL(input.rpcEndpoint);
    const current = this.storedMachine(input.id);
    if (cloudImageOperationActive(this.cloudImage(input.id)) && (input.operationId !== null || input.desiredState !== 'online')) throw new Error('Cloud image recovery has reserved this machine lifecycle');
    // Heartbeats with identical public state must not wake the account directory.
    if (current && current.label === input.label && current.state === input.state && current.rpcEndpoint === input.rpcEndpoint
      && current.kind === input.kind && current.notes === input.notes && current.provider === input.provider
      && current.desiredState === input.desiredState && current.lifecycleRevision === input.lifecycleRevision
      && current.operationId === input.operationId && current.error === input.error && (current.agentsMayAttach ?? true) === (input.agentsMayAttach ?? true)
      && current.owner === input.owner) return current;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`
        INSERT INTO fleet_machines(machine_id, definition_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(machine_id) DO UPDATE SET definition_json = excluded.definition_json, updated_at = excluded.updated_at
      `, input.id, JSON.stringify(input), new Date().toISOString());
      this.ctx.storage.sql.exec('DELETE FROM destroyed_machines WHERE machine_id=?', input.id);
      // Provisioning keeps its own lease; every other operation id is a power transition lease.
      if (input.operationId === null || this.hasPendingSandbox(input.id)) this.ctx.storage.sql.exec('DELETE FROM machine_operations WHERE machine_id=?', input.id);
      else this.ctx.storage.sql.exec('INSERT INTO machine_operations(machine_id,operation_id,deadline_at) VALUES(?,?,?) ON CONFLICT(machine_id) DO UPDATE SET operation_id=excluded.operation_id,deadline_at=excluded.deadline_at WHERE operation_id<>excluded.operation_id', input.id, input.operationId, Date.now() + MACHINE_OPERATION_LEASE_MS);
      this.changes.mark('machines');
    });
    this.publishFleetDirectory();
    this.changes.wake();
    this.ctx.waitUntil(this.armOperations());
    if (input.provider === 'cloudflare-sandbox' && input.state === 'online' && input.desiredState === 'online'
      && this.ctx.storage.sql.exec("SELECT owner FROM fleet_alarms WHERE owner='idle'").toArray().length === 0) {
      this.ctx.waitUntil(this.scheduleAlarm('idle', Date.now() + CLOUD_MACHINE_IDLE_CHECK_MS));
    }
    return input;
  }

  private storedMachine(machineId: string): FleetMachineDefinition | null {
    validateId(machineId);
    const row = this.ctx.storage.sql.exec<{ definition_json: string }>('SELECT definition_json FROM fleet_machines WHERE machine_id = ?', machineId).toArray()[0];
    if (!row) return null;
    const value = JSON.parse(row.definition_json) as Partial<FleetMachineDefinition> & Pick<FleetMachineDefinition, 'id' | 'label' | 'state' | 'rpcEndpoint'>;
    return normalizeMachine(value);
  }

  removeMachine(machineId: string, destroyed = false): boolean {
    validateId(machineId);
    if (cloudImageOperationActive(this.cloudImage(machineId))) throw new Error('Cloud image recovery has reserved this machine');
    destroyed ||= this.hasPendingSandbox(machineId);
    const removed = this.ctx.storage.transactionSync(() => {
      if (destroyed) this.ctx.storage.sql.exec('INSERT OR REPLACE INTO destroyed_machines(machine_id,destroyed_at) VALUES(?,?)', machineId, new Date().toISOString());
      this.ctx.storage.sql.exec('DELETE FROM sandbox_enrollments WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM sandbox_provisioning WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM forced_discards WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM machine_idle WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM machine_operations WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM machine_workspaces WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM machine_presence WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM machine_assignments WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM machine_tasks WHERE machine_id=?', machineId);
      this.ctx.storage.sql.exec('DELETE FROM machine_commands WHERE machine_id=?', machineId);
      this.profiles.forgetMachine(machineId);
      const removed = this.ctx.storage.sql.exec('DELETE FROM fleet_machines WHERE machine_id = ?', machineId).rowsWritten > 0;
      if (removed) {
        this.changes.mark('machines');
        this.ctx.storage.sql.exec('DELETE FROM cloud_images WHERE machine_id=?', machineId);
        this.changes.mark('cloud-images');
      }
      return removed;
    });
    if (removed) {
      this.machineTelemetry.delete(machineId);
      this.publishFleetDirectory();
      this.changes.wake();
    }
    return removed;
  }

  /** The team's machine profile library, each machine's readiness for it, team approvals and proposals. */
  machineProfiles(): MachineProfilesView {
    return this.profiles.view();
  }

  /** A new profile, or a new version of one (`machine-profiles.ts`); `approvedBy`: the Owner or Admin whose save
   * approves the version for team machines, where setup parked for it then runs (`runParkedSetup`). */
  async saveMachineProfile(input: unknown, by: string, approvedBy: string | null = null): Promise<MachineProfile> {
    const profile = await this.profiles.save(input, by, approvedBy);
    if (approvedBy !== null) this.runParkedSetup(profile.id, this.teamMachineIds());
    return profile;
  }

  /** The ids of the open proposals removed with the profile, or null when there was no such profile. */
  removeMachineProfile(id: string): string[] | null {
    return this.profiles.remove(id);
  }

  /** Approves the version for team machines, where setup parked for it then runs (`runParkedSetup`). */
  approveMachineProfileForTeam(id: string, hash: string, by: string): MachineProfile {
    const profile = this.profiles.approveForTeam(id, hash, by);
    this.runParkedSetup(profile.id, this.teamMachineIds());
    return profile;
  }

  proposeMachineProfile(input: unknown, by: string): Promise<ProfileProposalView> {
    return this.profiles.propose(input, by);
  }

  machineProfileProposal(id: string): ProfileProposalView | null {
    return this.profiles.proposal(id);
  }

  /** Saves the proposal's version, approved for team machines, where setup parked for it then runs (`runParkedSetup`). */
  approveMachineProfileProposal(input: { proposalId: string; hash: string; against: number | null; decider: { principalId: string; accountRole: ProfileApproverRole } }): { proposal: ProfileProposalView; profile: MachineProfile } {
    const approved = this.profiles.approveProposal(input);
    this.runParkedSetup(approved.profile.id, this.teamMachineIds());
    return approved;
  }

  declineMachineProfileProposal(input: { proposalId: string; reason: string; decider: { principalId: string; accountRole: ProfileApproverRole } }): ProfileProposalView {
    return this.profiles.declineProposal(input);
  }

  /** The execution hashes of the profiles among `ids` that `machineId` may claim (`LifecycleTransitionFacts.
   * profileApprovals`); none for a machine the fleet lacks. */
  async machineProfileApprovals(machineId: string, ids: readonly string[]): Promise<Record<string, true>> {
    const machine = this.storedMachine(machineId);
    if (!machine) return {};
    return this.profiles.profileApprovals({ id: machineId, owner: machine.owner ?? null }, ids);
  }

  /** The machine a refused profile claim names (`LifecycleTransitionFacts.profileMachine`); null for a machine the
   * fleet lacks. */
  profileMachine(machineId: string): { label: string; personal: boolean } | null {
    const machine = this.storedMachine(machineId);
    return machine ? { label: machine.label, personal: (machine.owner ?? null) !== null } : null;
  }

  /** Whose machine this is, without asking the relay for its presence. Releases before `machineAdmission` ask it for
   * every signed request, and a team can go back to one; `readMachine` asks it of a catalog that runs one. */
  machineEntry(machineId: string): Pick<MachineAdmission, 'label' | 'owner'> | null {
    const machine = this.storedMachine(machineId);
    return machine ? { label: machine.label, owner: machine.owner ?? null } : null;
  }

  /** What every signed request of the machine's key is judged by (`machine-access.ts`), read without asking the relay for
   * its presence as `getMachine` does. Null for a machine the fleet lacks. */
  async machineAdmission(machineId: string): Promise<MachineAdmission | null> {
    const workspaces = await this.machineWorkspaces(machineId);
    const machine = this.storedMachine(machineId);
    if (!machine) return null;
    const tasks = this.ctx.storage.sql.exec<{ kind: MachineTaskKind; project_id: string; ref: string }>("SELECT kind,project_id,ref FROM machine_tasks WHERE machine_id=? AND kind<>'cleanup' AND expires_at>?", machineId, Date.now()).toArray()
      .map(row => ({ kind: row.kind, projectId: row.project_id === '' ? null : row.project_id, ref: row.ref }));
    return { label: machine.label, owner: machine.owner ?? null, workspaces, tasks };
  }

  /** The enrolled team machines: a team approval approves a version on these. */
  private teamMachineIds(): string[] {
    return this.storedMachines().filter((machine) => (machine.owner ?? null) === null && machine.desiredState !== 'removed').map((machine) => machine.id);
  }

  /** In the background, once a decision or approval lets `machineIds` run `profileId`'s current version: each workspace
   * attached there whose project's current revision names the profile runs again the setup steps it parked waiting for
   * approval (`SpaceAuthority.runParkedSetup`). A workspace that fails is logged; the others still run. */
  private runParkedSetup(profileId: string, machineIds: readonly string[]): void {
    const names = new Map<string, Promise<boolean>>();
    const namesProfile = (projectId: string) => {
      let named = names.get(projectId);
      if (!named) {
        named = acrossRelease(() => accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).currentEnvironment()).then((current) => current?.snapshot.profiles.includes(profileId) ?? false);
        names.set(projectId, named);
      }
      return named;
    };
    const run = async (machineId: string, workspace: MachineWorkspace) => {
      if (!await namesProfile(workspace.projectId)) return;
      await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspace.workspaceId}`).runParkedSetup({ ...workspace, machineId });
    };
    this.ctx.waitUntil(Promise.all(machineIds.map(async (machineId) => {
      const workspaces = await this.machineWorkspaces(machineId);
      await Promise.all(workspaces.map((workspace) => run(machineId, workspace).catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'parked_setup_failed', machineId, workspaceId: workspace.workspaceId, profileId, message: error instanceof Error ? error.message : String(error) }));
      })));
    })).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'parked_setup_failed', profileId, message: error instanceof Error ? error.message : String(error) }));
    }));
  }

  /** The current versions of the library profiles among `ids` (a project's revision's). */
  projectMachineProfiles(ids: readonly string[]): ProjectMachineProfile[] {
    return this.profiles.current(ids);
  }

  recordProfileReadiness(machineId: string, entries: readonly Omit<MachineProfileReadiness, 'machineId' | 'checkedAt'>[]): void {
    this.profiles.record(machineId, entries);
  }

  /** For each library profile among `ids`, the machines ready for its current version and approved for it there. */
  readyMachines(ids: readonly string[]): Record<string, string[]> {
    return this.profiles.readyMachines(ids, (machineId) => ({ id: machineId, owner: this.storedMachine(machineId)?.owner ?? null }));
  }

  /** Records `decider`'s decision on machine `input.machineId` (`machine-profiles.ts` `decide`); refused for a machine
   * the fleet lacks. An approval lets setup parked for the profile there run (`runParkedSetup`). Answers the profile's
   * name, the machine's label and owner, and the decision. */
  decideMachineProfile(input: MachineProfileDecisionInput, decider: ProfileDecider): { profile: string; profileId: string; n: number; machine: ProfileMachine; label: string } {
    const stored = this.storedMachine(input.machineId);
    if (!stored) throw new Error(`No machine is named ${input.machineId}`);
    const machine = { id: input.machineId, owner: stored.owner ?? null };
    const { profile } = this.profiles.decide(machine, input, decider);
    if (input.decision === 'approved') this.runParkedSetup(profile.id, [input.machineId]);
    return { profile: profile.name, profileId: profile.id, n: profile.versions[0]?.n ?? 0, machine, label: stored.label };
  }

  /** The decisions `machineId`'s owner owes for the profiles among `ids` (Q-F2), with the machine's label; none for a
   * team machine or one the fleet lacks. */
  machineProfileAsks(machineId: string, ids: readonly string[]): Array<{ machineId: string; machine: string; profileId: string; name: string; n: number; hash: string; owner: string }> {
    const stored = this.storedMachine(machineId);
    if (!stored) return [];
    return this.profiles.asks({ id: machineId, owner: stored.owner ?? null }, ids).map((ask) => ({ machineId, machine: stored.label, ...ask }));
  }

  wasMachineDestroyed(machineId: string): boolean {
    validateId(machineId);
    return this.ctx.storage.sql.exec('SELECT machine_id FROM destroyed_machines WHERE machine_id=?', machineId).toArray().length > 0;
  }

  private storedMachines(): FleetMachineDefinition[] {
    return this.ctx.storage.sql.exec<{ definition_json: string }>('SELECT definition_json FROM fleet_machines ORDER BY machine_id').toArray()
      .map((row) => {
        const value = JSON.parse(row.definition_json) as Partial<FleetMachineDefinition> & Pick<FleetMachineDefinition, 'id' | 'label' | 'state' | 'rpcEndpoint'>;
        return normalizeMachine(value);
      });
  }
}

/** What the idle stop shows on each running cloud machine for the placement index's progress (`stopIdleSandboxes`):
 * nothing once it is built; the workspaces read `MACHINE_PLACEMENT_READ_ATTEMPTS` times without success, the first
 * named with its last reason; otherwise how many workspaces are left to read. */
function idleStopStatus(index: PlacementIndexProgress): string | null {
  if (index.complete) return null;
  const stuck = index.failed.filter(workspace => workspace.failures >= MACHINE_PLACEMENT_READ_ATTEMPTS);
  const first = stuck[0];
  if (!first) return `${IDLE_STOP_PAUSED} while GitSpace checks this team's workspaces for work held on its machines: ${index.remaining} ${index.remaining === 1 ? 'workspace' : 'workspaces'} left to check.`;
  const others = stuck.length - 1;
  return `${IDLE_STOP_PAUSED}: GitSpace could not read workspace ${first.name === null ? first.workspaceId : `“${first.name}” (${first.workspaceId})`} ${first.failures} times in a row (${first.reason.slice(0, 300)}).`
    + (others > 0 ? ` ${others} more ${others === 1 ? 'workspace' : 'workspaces'} could not be read either.` : '')
    + ` An unread workspace may hold work on this machine, so it keeps running; GitSpace retries every ${CLOUD_MACHINE_IDLE_CHECK_MS / 60_000} minutes.`;
}

/** Only what this release knows of a stored machine: a field a later one added would have the whole list refused. */
function normalizeMachine(value: Partial<FleetMachineDefinition> & Pick<FleetMachineDefinition, 'id' | 'label' | 'state' | 'rpcEndpoint'>): FleetMachineDefinition {
  const state = ['provisioning', 'online', 'sleeping', 'offline', 'resuming', 'deleting', 'error'].includes(value.state) ? value.state : 'offline';
  return {
    id: value.id,
    label: value.label,
    rpcEndpoint: value.rpcEndpoint,
    state,
    kind: value.kind ?? 'physical',
    provider: value.provider ?? (value.kind === 'sandbox' ? 'cloudflare-sandbox' : 'physical'),
    notes: value.notes ?? '',
    desiredState: value.desiredState ?? (state === 'offline' ? 'offline' : 'online'),
    lifecycleRevision: value.lifecycleRevision ?? 0,
    operationId: value.operationId ?? null,
    error: value.error ?? null,
    ...(value.agentsMayAttach === undefined ? {} : { agentsMayAttach: value.agentsMayAttach }),
    ...(value.owner === undefined ? {} : { owner: value.owner }),
  };
}

function validateId(value: string): void {
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(value)) throw new Error('Catalog id is invalid');
}
