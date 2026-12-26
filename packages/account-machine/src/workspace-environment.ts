import { mkdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
  executionHash, loadEnvironmentBundle, parseEnvironmentBundleJson, parseLifecycleBindingsJson, resolveEnvironmentProfile,
  resolveExecutionApproval, deriveLifecycleExecutions, applyMachineProfiles, PROFILE_EXECUTION_PREFIX, isInteractiveLifecycleScript, skippedInteractiveScriptLine,
  effectiveEnvironmentValues, assertEnvironmentExecutionReady, environmentPreparationPhases, lifecyclePhaseRetired, workspaceLifecycleRetired,
  EnvironmentError, environmentFailure, isLifecycleRunActive, lifecycleStopReason, sanitizeLifecycleOutput, assertLifecycleRequestIdentity, parseLifecycleRunRequest, LifecycleLogReader,
  parseIngressFile, parseServiceIngressContent, serviceIngressContent, serviceIngressGroupsContent, signedCallerServices, SERVICE_INGRESS_EXECUTION_ID,
  type ApprovalSource, type EffectiveEnvironmentProfile, type EnvironmentBundle, type HostedIngressCredential, type LifecycleBindingUpdates, type LifecycleIncident, type ServiceIngressGroup,
  type EnvironmentLifecycleAuthority, type LifecyclePhase, type LifecycleRun, type LifecycleRunPhase, type LifecycleState, type LifecycleRunRequest,
} from '@gitspace/protocol-environment';
import type { EffectiveSecretMetadata } from '@gitspace/protocol';
import { redactKnown } from '@gitspace/protocol/redact';
import type { WorkspaceCheckouts, WorkspaceLifecyclePlanResult, WorkspaceLifecyclePlanStep } from './workspace-hub.js';
import type { CloudSpaceCheckpointAuthority, SecretUse } from './cloud-space-authority.js';
import { listRootFolder, readRootFile } from './root-files.js';
import { parseServiceDefinitions, readServicesJson, serviceUrlEnvironment, type WorkspaceServiceManager } from './workspace-services.js';
import { commandSandbox, ContainedFiles, ContainedPathError, inheritedCommandEnvironment, type ContainedWatcher } from '@gitspace/supervisor';
import { checkpointRepository, machinePlatformEnvironment, workspaceGatewayEnvironment, type LocalAttachment } from '@gitspace/runtime-machine';
import { gitPersonEnvironment } from './github-credential-helper.js';
import type { RuntimeCacheObservation } from '@gitspace/protocol-runtime';


export interface EnvironmentExecutionView {
  id: string;
  kind: 'check' | 'script' | 'ingress';
  label: string;
  command: string;
  content: string;
  hash: string;
  approval: ApprovalSource | null;
  phase?: LifecyclePhase;
  fileName?: string;
  interactive?: boolean;
}
export interface EnvironmentExecutionResult { id: string; hash: string; exitCode: number; stdout: string; stderr: string }
export interface WorkspaceEnvironmentView {
  spaceId: string;
  projectId: string;
  bundle: EnvironmentBundle;
  selectedProfile: string;
  effective: EffectiveEnvironmentProfile;
  values: { global: Readonly<Record<string, string>>; project: Readonly<Record<string, string>>; workspace: Readonly<Record<string, string>>; effective: Readonly<Record<string, string>> };
  configuredSecrets: readonly string[];
  secretMetadata: readonly EffectiveSecretMetadata[];
  executions: readonly EnvironmentExecutionView[];
  runs: LifecycleState['runs'];
  lifecycle: LifecycleState;
}
export interface EnvironmentSecretMaterializer {
  listEffectiveSecrets(projectId: string, workspaceId: string | null): Promise<EffectiveSecretMetadata[]>;
  materializeProjectSecrets(projectId: string, names: string[], workspaceId: string | null, use: SecretUse): Promise<Record<string, string>>;
}
/** An accepted run's request: `principalId` is the person who asked for it, whose secrets' rules its scripts meet
 * (absent: the account's own run). */
interface LifecycleRunOptions {
  runId: string;
  interactive?: boolean;
  deadlineAt?: string;
  principalId?: string | null;
  accepted: (run: LifecycleRun) => void;
}
export interface EnvironmentLifecycleRunner {
  runLifecyclePlan(spaceId: string, phase: LifecycleRunPhase, steps: readonly WorkspaceLifecyclePlanStep[], env: Record<string, string>, options?: { runId?: string; interactive?: boolean; deadlineAt?: string; redactNames?: readonly string[]; onStarted?: () => Promise<void>; onOutput?: (output: string) => Promise<void>; directory?: string; machineSetup?: boolean }): Promise<WorkspaceLifecyclePlanResult>;
  cancelLifecycleRun?(spaceId: string, terminalName: string, directory?: string): Promise<void>;
}
/** Far above what the files a run's scripts write for GitSpace may hold (64 KiB of text). */
const RUN_FILE_LIMIT_BYTES = 256 * 1024;
/** A file a run's scripts wrote in the folder made for it, or null when they wrote none; never one they linked to. */
async function readRunFile(run: ContainedFiles, name: string): Promise<string | null> {
  return run.readText(name, RUN_FILE_LIMIT_BYTES).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error));
}

export class WorkspaceEnvironmentManager {
  private readonly accepting = new Map<string, { phase: LifecycleRunPhase; interactive?: boolean; promise: Promise<LifecycleRun> }>();
  /** Runs executing in this process; `update` hands a run the cloud's current record. */
  private readonly active = new Map<string, { projectId: string; spaceId: string; terminalName: string; directory?: string; update(run: LifecycleRun): void }>();
  constructor(
    private readonly checkouts: WorkspaceCheckouts,
    private readonly secrets: EnvironmentSecretMaterializer | undefined,
    private readonly runner: EnvironmentLifecycleRunner | undefined,
    private readonly authority: EnvironmentLifecycleAuthority & Pick<CloudSpaceCheckpointAuthority, 'listProjectWorkspaces' | 'registerHostedIngress' | 'machineProfiles' | 'signedCallers' | 'lifecycleRetiredAt'>,
    private readonly options: { machineId: string; stateRoot: string; services: Pick<WorkspaceServiceManager, 'workspaceUrls'> },
  ) {}

  /** The checkout a lifecycle operation reads: the named attachment, else this machine's held checkout. `rootFiles`:
   * where its root files (`.gitspace/*`) are read, its first repository's root, as the cloud reads them. */
  private space(spaceId: string, attachment?: LocalAttachment): { id: string; projectId: string; rootPath: string; rootFiles: string; kind: 'base' | 'worktree' } {
    if (attachment) {
      const { workspaceId, projectId } = attachment.attachment;
      return { id: workspaceId, projectId, rootPath: attachment.rootPath, rootFiles: checkpointRepository(attachment).root, kind: String(workspaceId) === String(projectId) ? 'base' : 'worktree' };
    }
    const rootPath = this.checkouts.path(spaceId);
    const rootFiles = this.checkouts.rootFiles(spaceId);
    const projectId = this.checkouts.projectId(spaceId);
    if (!rootPath || !rootFiles || !projectId) throw new EnvironmentError('NotFound', `Space ${spaceId} does not exist`, { spaceId });
    return { id: spaceId, projectId, rootPath, rootFiles, kind: spaceId === projectId ? 'base' : 'worktree' };
  }

  async view(spaceId: string, cloudOnly = false, attachment?: LocalAttachment): Promise<WorkspaceEnvironmentView> {
    const space = this.space(spaceId, attachment);
    let lifecycle = await this.authority.getLifecycleState(space.projectId, spaceId);
    if (attachment) {
      // Runs are newest first: the newest run's binding wins.
      const copyBindings = lifecycle.runs.filter(run => run.attachment?.attachmentId === attachment.attachment.attachmentId && run.attachment.generation === attachment.attachment.generation).reduceRight<Record<string, string>>((bindings, run) => ({ ...bindings, ...run.bindings }), {});
      lifecycle = { ...lifecycle, bindings: { ...lifecycle.bindings, ...copyBindings } };
    }
    const available = (attachment !== undefined || !cloudOnly)
      && await stat(space.rootPath).then((entry) => entry.isDirectory(), (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? false : Promise.reject(error));
    // The bundle and lifecycle scripts are root files: with several repositories the workspace root is a plain folder,
    // and they are read at the first repository's root (multi-repo flag 6).
    const source = available ? await readRootFile(space.rootFiles, '.gitspace/bundle.json') : null;
    const bundle = source !== null ? parseEnvironmentBundleJson(source)
      : lifecycle.bundleJson !== null ? parseEnvironmentBundleJson(lifecycle.bundleJson)
        : loadEnvironmentBundle({ version: 1, defaultProfile: 'base', profiles: { base: {} } });
    if (!attachment && (source !== null || lifecycle.bundleJson !== null) && JSON.stringify(bundle) !== lifecycle.bundleJson) {
      lifecycle = await this.authority.mutateLifecycleState(space.projectId, spaceId, { op: 'configure', bundleJson: JSON.stringify(bundle) });
    }
    const selectedProfile = lifecycle.selectedProfile ?? bundle.defaultProfile;
    const effective = resolveEnvironmentProfile(bundle, selectedProfile);
    const effectiveValues = effectiveEnvironmentValues(bundle, effective, lifecycle.values);
    const projectApprovals = new Set(lifecycle.approvals.filter((item) => item.scope === 'project').map((item) => item.executionHash));
    const workspaceApprovals = new Set(lifecycle.approvals.filter((item) => item.scope === 'workspace').map((item) => item.executionHash));
    const approval = (hash: string) => resolveExecutionApproval({ executionHash: hash, projectApprovals, workspaceApprovals });
    // The same derivation the cloud applies to a cloud workspace's checkpoint: equal content, equal approval hash. The
    // project's machine profiles replace the repository's checks and `machine/prepare` scripts once it has a revision,
    // and its Signed callers replace `.gitspace/services.json`'s routes.
    const derived = available ? await applyMachineProfiles(await deriveLifecycleExecutions({
      bundle, selectedProfile,
      list: (phase) => listRootFolder(space.rootFiles, join('.gitspace/lifecycle', phase)),
      read: async (phase, fileName) => {
        const path = join('.gitspace/lifecycle', phase, fileName);
        const content = await readRootFile(space.rootFiles, path);
        if (content === null) throw new EnvironmentError('ContentChanged', `${path} was removed while the environment was read`, { path });
        return { command: join(space.rootFiles, path), content };
      },
      services: () => readServicesJson(space.rootFiles),
      signedCallers: await this.authority.signedCallers(space.projectId),
    }), await this.authority.machineProfiles(space.projectId)) : null;
    const executions: EnvironmentExecutionView[] = (derived ?? lifecycle.executions).map((execution) => ({
      ...execution, phase: execution.phase ?? undefined, fileName: execution.fileName ?? undefined, approval: approval(execution.hash), ...(execution.kind === 'script' ? { interactive: isInteractiveLifecycleScript(execution.content) } : {}),
    }));
    if (!attachment && derived && (source !== null || derived.length > 0) && JSON.stringify(derived) !== JSON.stringify(lifecycle.executions)) {
      lifecycle = await this.authority.mutateLifecycleState(space.projectId, spaceId, { op: 'configure', bundleJson: JSON.stringify(bundle), executions: derived });
    }
    const secretMetadata = await this.secrets?.listEffectiveSecrets(space.projectId, space.kind === 'base' ? null : space.id) ?? [];
    return {
      spaceId, projectId: space.projectId, bundle, selectedProfile, effective,
      values: { ...lifecycle.values, effective: effectiveValues },
      configuredSecrets: secretMetadata.map((secret) => secret.name), secretMetadata,
      executions, runs: lifecycle.runs, lifecycle,
    };
  }


  /** The request ends after durable acceptance; no caller signal owns execution. `principalId`: who asked for the run. */
  async acceptRun(spaceId: string, candidate: LifecycleRunRequest, attachment?: LocalAttachment, principalId: string | null = null): Promise<LifecycleRun> {
    const request = parseLifecycleRunRequest(candidate);
    const key = `${spaceId}:${request.runId}`;
    const accepting = this.accepting.get(key);
    if (accepting) {
      assertLifecycleRequestIdentity(request, accepting);
      return accepting.promise;
    }
    const space = this.space(spaceId, attachment);
    const state = await this.authority.getLifecycleState(space.projectId, spaceId);
    const concurrent = this.accepting.get(key);
    if (concurrent) {
      assertLifecycleRequestIdentity(request, concurrent);
      return concurrent.promise;
    }
    const existing = state.runs.find((run) => run.id === request.runId);
    if (existing) {
      assertLifecycleRequestIdentity(request, existing);
      return existing;
    }
    const accepted = Promise.withResolvers<LifecycleRun>();
    this.accepting.set(key, { phase: request.phase, interactive: request.interactive, promise: accepted.promise });
    const options = { ...request, principalId, accepted: (run: LifecycleRun) => { this.accepting.delete(key); accepted.resolve(run); } };
    const execution = attachment && !request.phase.startsWith('cloud/')
      ? this.runApproved(spaceId, request.phase, request.rerun ?? true, attachment.rootPath, options, attachment)
      : request.phase === 'checks'
        ? this.runApproved(spaceId, 'checks', true, undefined, options)
        : this.runPhase(spaceId, request.phase, request.rerun ?? false, options);
    void execution.catch((error: unknown) => {
      accepted.reject(error);
      console.error('[gitspace-lifecycle] accepted operation requires attention', request.runId, error);
    }).finally(() => { this.accepting.delete(key); });
    return accepted.promise;
  }

  async cancelRun(spaceId: string, runId: string): Promise<LifecycleRun> {
    const space = this.space(spaceId);
    const state = await this.authority.mutateLifecycleState(space.projectId, spaceId, { op: 'cancel', runId });
    const run = state.runs.find((entry) => entry.id === runId);
    if (!run) throw new EnvironmentError('NotFound', 'Lifecycle run does not belong to this workspace', { runId });
    const active = this.active.get(runId);
    if (active && this.runner?.cancelLifecycleRun) await this.runner.cancelLifecycleRun(spaceId, active.terminalName, active.directory);
    return run;
  }
  async runChecks(spaceId: string): Promise<readonly EnvironmentExecutionResult[]> {
    return this.runApproved(spaceId, 'checks', true);
  }

  async runPhase(spaceId: string, phase: LifecyclePhase, rerun = false, request?: LifecycleRunOptions): Promise<readonly EnvironmentExecutionResult[]> {
    const current = await this.view(spaceId);
    if (phase === 'cloud/provision') await this.authority.mutateLifecycleState(current.projectId, spaceId, { op: 'policy', automatic: true });
    let result: readonly EnvironmentExecutionResult[] = [];
    for (const next of environmentPreparationPhases(phase, false)) {
      const operation = request ? { ...request, interactive: next === 'checks' ? false : request.interactive, runId: next === phase ? request.runId : `${request.runId}:${next.replace('/', '-')}`, accepted: next === phase ? request.accepted : () => undefined } : undefined;
      const completed = await this.runApproved(spaceId, next, next === phase ? rerun : next === 'checks', undefined, operation);
      if (next === phase) result = completed;
    }
    return result;
  }

  /** `workspaceLifecycleRetired` for the workspace: its repository's `.gitspace/lifecycle` scripts no longer run. */
  async lifecycleRetired(projectId: string, spaceId: string): Promise<boolean> {
    const [state, retiredAt] = await Promise.all([this.authority.getLifecycleState(projectId, spaceId), this.authority.lifecycleRetiredAt(projectId)]);
    return workspaceLifecycleRetired(state, retiredAt);
  }

  /** Runs every setup phase on a machine cache. A failed phase is recorded on its step and the next phase still runs. A
   * workspace whose lifecycle is retired runs only the phases its project's machine profiles supply checks or setup
   * scripts for, and `machine/prepare` also when its revision declares signed callers, which that run registers; it
   * records no step for the others. */
  async prepareAttachment(local: LocalAttachment, signal: AbortSignal, progress?: (step: RuntimeCacheObservation['setup'][number]) => Promise<void>): Promise<void> {
    const { workspaceId, projectId, attachmentId, generation } = local.attachment;
    const retired = await this.lifecycleRetired(projectId, workspaceId);
    const executions = retired ? (await this.view(workspaceId, false, local)).executions : [];
    const phases = (['machine/prepare', 'checks', 'workspace/materialize'] as const).filter(phase => !retired
      || !lifecyclePhaseRetired(phase, retired) && executions.some(execution => phase === 'checks' ? execution.kind === 'check' : execution.phase === phase || (phase === 'machine/prepare' && execution.kind === 'ingress')));
    for (const phase of phases) {
      signal.throwIfAborted();
      const runId = `attachment:${attachmentId}:${generation}:${phase}`;
      await progress?.({ phase, state: 'running', runId, error: null });
      let cancellation: Promise<unknown> | undefined;
      const cancel = () => { cancellation ??= this.authority.mutateLifecycleState(projectId, workspaceId, { op: 'cancel', runId }); void cancellation.catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const results = await this.runApproved(workspaceId, phase, true, local.rootPath, {
          runId, deadlineAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          accepted: () => { if (signal.aborted) cancel(); },
        }, local);
        if (results.some(result => result.exitCode !== 0)) throw new EnvironmentError('ExecutionFailed', 'Attachment preparation failed', { attachmentId, phase });
        signal.throwIfAborted();
        await progress?.({ phase, state: 'succeeded', runId, error: null });
      } catch (error) {
        const waiting = error instanceof EnvironmentError && ['ApprovalRequired', 'RunConflict'].includes(error.code);
        const message = error instanceof Error ? error.message : String(error);
        await progress?.({ phase, state: waiting ? 'waiting-for-approval' : 'failed', runId, error: message.slice(0, 2000) });
        if (signal.aborted) throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
        await cancellation;
      }
    }
  }

  /** An `environment` notice for a workspace (every workspace with a run here when null): each of this machine's runs
   * there takes the cloud's current record, so a cancelled run stops. A run the cloud still shows active that no
   * process here owns (the runtime restarted) is stopped if its terminal remains and finished as interrupted. */
  async environmentChanged(spaceId: string | null): Promise<void> {
    const spaces = new Map<string, string>();
    for (const run of this.active.values()) if (spaceId === null || run.spaceId === spaceId) spaces.set(run.spaceId, run.projectId);
    const held = spaceId === null ? null : this.checkouts.projectId(spaceId);
    if (spaceId !== null && held !== null && !spaces.has(spaceId)) spaces.set(spaceId, held);
    for (const [space, projectId] of spaces) {
      const state = await this.authority.getLifecycleState(projectId, space);
      for (const run of state.runs) {
        if (run.machineId !== this.options.machineId || !isLifecycleRunActive(run)) continue;
        const local = this.active.get(run.id);
        if (local) { local.update(run); continue; }
        if (!run.cancelRequestedAt || [...this.accepting.keys()].includes(`${space}:${run.id}`)) continue;
        if (run.terminalName) await this.runner?.cancelLifecycleRun?.(space, run.terminalName).catch(() => undefined);
        await this.authority.mutateLifecycleState(projectId, space, {
          op: 'finish', runId: run.id, status: 'interrupted', exitCode: 1, results: [], output: 'The machine runtime restarted during this run.', bindings: {},
          failure: { code: 'Interrupted', message: 'The machine runtime restarted during this run; the outcome of its scripts is unknown', context: { runId: run.id } },
        });
      }
    }
  }

  async runLog(spaceId: string, runId: string, offset = 0) {
    const space = this.space(spaceId);
    return this.authority.getLifecycleRunLog(space.projectId, spaceId, runId, offset);
  }

  private async runApproved(spaceId: string, phase: LifecycleRunPhase, rerun: boolean, workingDirectory?: string, request?: LifecycleRunOptions, attachment?: LocalAttachment): Promise<readonly EnvironmentExecutionResult[]> {
    const space = this.space(spaceId, attachment);
    const current = await this.view(spaceId, workingDirectory !== undefined, attachment);
    // The `ingress` execution is approved, never run.
    const phaseExecutions = current.executions.filter((execution): execution is EnvironmentExecutionView & { kind: 'check' | 'script' } => execution.kind !== 'ingress' && (phase === 'checks' ? execution.kind === 'check' : execution.phase === phase));
    // Without a terminal, interactive scripts are skipped and recorded instead of refusing the whole phase.
    const skipped = request?.interactive ? [] : phaseExecutions.filter((execution) => execution.interactive);
    const planned = phaseExecutions.filter((execution) => !skipped.includes(execution));
    const skippedOutput = skipped.map((execution) => `${skippedInteractiveScriptLine(execution.fileName ?? execution.label)}\n`).join('');
    // An attached machine runs in its own checkout, so it can open a terminal; a detached runner directory cannot.
    if (request?.interactive && (phase === 'checks' || (workingDirectory !== undefined && !attachment))) throw new EnvironmentError('InvalidConfiguration', 'Interactive lifecycle execution requires a script phase in an open workspace');
    // A machine profile's setup, which Owners and Admins approve for team machines and a machine's owner for their own,
    // sets up the machine for every workspace, outside any boundary. Everything else here is the workspace's: a
    // repository's scripts are approved by its project's members. The approval covers the setup's script alone, so
    // nothing the workspace or its repository chose reaches it: no value, secret, binding, service URL or tool.
    const machineSetup = phase === 'machine/prepare' && planned.length > 0 && planned.every((execution) => execution.id.startsWith(PROFILE_EXECUTION_PREFIX));
    const effective = machineSetup ? { ...current.effective, values: [], secrets: [] } : current.effective;
    const values = machineSetup ? {} : current.values.effective;
    assertEnvironmentExecutionReady({
      phase, state: current.lifecycle, bundle: current.bundle, effective, values,
      configuredSecrets: current.configuredSecrets, executionCount: planned.length,
      holder: true,
      detached: workingDirectory !== undefined, runnerAvailable: this.runner !== undefined, attachment: attachment !== undefined,
    });
    const checkout = workingDirectory ?? space.rootFiles;
    // The workspace URLs of the services the project's revision names in its Signed callers, or with no revision of the
    // checkout's declared services, named from the declared port order either way; a broken services.json refuses the run
    // before its claim.
    const signedCallers = await this.authority.signedCallers(current.projectId);
    const declared = machineSetup ? [] : parseServiceDefinitions(await readServicesJson(checkout));
    const services = machineSetup ? [] : signedCallers === null ? declared : signedCallerServices(signedCallers, declared);
    const serviceUrls = serviceUrlEnvironment(this.options.services.workspaceUrls(spaceId, services));
    const secretNames = planned.length > 0 ? [...effective.secrets] : [];
    const steps = await Promise.all(planned.map(async (execution): Promise<WorkspaceLifecyclePlanStep> => {
      // A profile's checks and setup come from the cloud with their content; the repository's scripts are files.
      const file = execution.phase && execution.fileName ? join('.gitspace/lifecycle', execution.phase, execution.fileName) : null;
      const content = execution.kind === 'check' ? execution.command : workingDirectory || file === null ? execution.content : await readRootFile(space.rootFiles, file);
      if (content === null || await executionHash({ kind: execution.kind, command: content }) !== execution.hash) throw new EnvironmentError('ContentChanged', `Execution content changed before claim: ${execution.label}`, { executionId: execution.id });
      const command = workingDirectory && file !== null ? join(workingDirectory, file) : execution.command;
      return { id: execution.id, kind: execution.kind, command, ...(execution.kind === 'script' ? { content } : {}) };
    }));
    const runId = request?.runId ?? crypto.randomUUID();
    // Terminal names are plain identifiers; run ids may contain ':' and '/'.
    const terminalId = crypto.randomUUID();
    const terminalName = `life-${terminalId}`;
    if (this.active.has(runId)) throw new EnvironmentError('RunConflict', 'Operation is already executing; observe its durable state', { runId });
    const state = await this.authority.mutateLifecycleState(current.projectId, spaceId, {
      op: 'claim', runId, phase, profile: current.selectedProfile, executionHashes: planned.map((execution) => execution.hash),
      interactive: request?.interactive ?? false,
      generation: null, rerun, terminalName, ...(request?.deadlineAt ? { deadlineAt: request.deadlineAt } : {}),
      ...(attachment ? { attachment: { attachmentId: attachment.attachment.attachmentId, generation: attachment.attachment.generation } } : {}),
    });
    const acceptedRun = state.runs.find((run) => run.id === runId);
    if (!acceptedRun) throw new EnvironmentError('RunConflict', 'Authority did not persist the accepted lifecycle run', { runId });
    if (state.claim?.status === 'skipped' || state.claim?.status === 'existing') {
      request?.accepted(acceptedRun);
      if (isLifecycleRunActive(acceptedRun)) throw new EnvironmentError('RunConflict', 'Operation is already executing; observe its durable state', { runId });
      if (acceptedRun.status !== 'succeeded') throw new EnvironmentError(acceptedRun.failure?.code ?? 'ExecutionFailed', acceptedRun.failure?.message ?? 'Previous operation failed; explicit retry requires a new run identity', acceptedRun.failure?.context ?? { runId });
      return acceptedRun.results.flatMap((result) => result.exitCode === null ? [] : [{ id: result.id, hash: planned.find((entry) => entry.id === result.id)?.hash ?? '', exitCode: result.exitCode, stdout: result.output, stderr: '' }]);
    }
    if (state.claim?.status !== 'claimed') throw new EnvironmentError('RunConflict', state.claim?.reason ?? 'Lifecycle execution is awaiting approval');
    const sandbox = commandSandbox();
    const confined = !machineSetup && sandbox?.applies ? sandbox : null;
    // The workspace's temporary folder, or the machine's: no workspace can change either one's own name.
    const scratch = new ContainedFiles(await realpath(confined ? await confined.scratchRoot(spaceId) : tmpdir()));
    const runFolder = await scratch.makeTemporaryFolder('gitspace-lifecycle-');
    const directory = join(scratch.root, runFolder);
    const run = new ContainedFiles(directory);
    // `cloud/provision` and `workspace/materialize` scripts register signed callers, and in a project with a saved
    // revision (whose workspaces may no longer run those phases) `machine/prepare` does too.
    const ingressFile = phase === 'cloud/provision' || phase === 'workspace/materialize' || (signedCallers !== null && phase === 'machine/prepare') ? join(directory, 'ingress.json') : null;
    let secretValues: Record<string, string> = {};
    let started = false;
    let stopped = false;
    let monitor: Promise<void> | undefined;
    let bindingWatcher: ContainedWatcher | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let launched = false;
    let stopping: Promise<void> | undefined;
    const enforceStop = async (): Promise<void> => {
      if (!launched || stopped) return;
      const stop = lifecycleStopReason(acceptedRun, new Date().toISOString());
      if (!stop) return;
      failure = new EnvironmentError(stop.code, stop.message, stop.context);
      if (!this.runner?.cancelLifecycleRun) throw new EnvironmentError('ExecutionFailed', 'The runner cannot stop a lifecycle run', { runId });
      stopping ??= this.runner.cancelLifecycleRun(spaceId, terminalName, workingDirectory);
      await stopping;
    };
    const scheduleDeadline = (): void => {
      const remaining = Date.parse(acceptedRun.deadlineAt) - Date.now();
      if (remaining <= 0) void enforceStop().catch((error: unknown) => { failure ??= error; });
      else deadlineTimer = setTimeout(scheduleDeadline, Math.min(remaining, 2_147_483_647));
    };
    let result: WorkspaceLifecyclePlanResult | undefined;
    let failure: unknown;
    let logPending = '';
    const scriptLog = new LifecycleLogReader({ ids: planned.map((execution) => execution.id), outputLimit: Math.min(16_000, Math.floor(64_000 / Math.max(1, planned.length))) });
    // The run's materialized secret values: redacted from its output (`redactKnown`) and refused as bindings.
    let redactions: string[] = [];
    const sanitize = (output: string) => sanitizeLifecycleOutput(redactKnown(output, redactions));
    let retainedLogCharacters = 256;
    let incidents: LifecycleIncident[] | undefined;
    // A failed progress write is reported on the run's next write; refusals end the run.
    const reportTransportFailure = (error: unknown): void => {
      if (environmentFailure(error)) throw error;
      incidents ??= [{ id: `${runId}:transport`, kind: 'transport', occurredAt: new Date().toISOString(), message: sanitize(error instanceof Error ? error.message : String(error)), failure: null }];
    };
    this.active.set(runId, {
      projectId: current.projectId, spaceId, terminalName, ...(workingDirectory ? { directory: workingDirectory } : {}),
      update: (run) => { Object.assign(acceptedRun, run); void enforceStop().catch((error: unknown) => { failure ??= error; }); },
    });
    request?.accepted(acceptedRun);
    try {
      const definition = (await this.authority.listProjectWorkspaces(current.projectId)).find((workspace) => workspace.id === spaceId && workspace.projectId === current.projectId);
      secretValues = secretNames.length ? await this.secrets?.materializeProjectSecrets(current.projectId, secretNames, space.kind === 'base' ? null : space.id, { principalId: request?.principalId ?? null, channel: 'script', purpose: phase }) ?? {} : {};
      redactions = Object.values(secretValues);
      retainedLogCharacters = Math.max(256, ...redactions.map((value) => value.length));
      if (secretNames.some((name) => secretValues[name] === undefined)) throw new EnvironmentError('MissingSecret', 'Project secret materialization is unavailable');
      await run.write('output.json', JSON.stringify({ bindings: {} }), { mode: 0o600 });
      // Tools a workspace's scripts install are its own; the machine's shared ones stay on its `PATH` after them.
      const shared = join(this.options.stateRoot, 'tools');
      const tools = confined ? confined.toolsFolder(spaceId) : shared;
      await mkdir(join(shared, 'bin'), { recursive: true, mode: 0o700 });
      const inherited = confined ? { ...inheritedCommandEnvironment(), ...await confined.environment(checkout) } : Object.fromEntries(Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith('GITSPACE_'),
      ));
      const env = {
        ...inherited, ...values, ...secretValues,
        HOME: inherited.HOME ?? homedir(),
        PATH: [...new Set([join(tools, 'bin'), join(shared, 'bin')]), ...inherited.PATH ? [inherited.PATH] : []].join(':'),
        GITSPACE_MACHINE_TOOLS: tools,
        GIT_TERMINAL_PROMPT: '0', ...machinePlatformEnvironment(), ...workspaceGatewayEnvironment(spaceId),
        GITSPACE_PROJECT_ID: current.projectId, GITSPACE_WORKSPACE_ID: spaceId, GITSPACE_MACHINE_ID: this.options.machineId,
        // What approved machine setup leaves running is the machine's (`programsLeft`).
        ...(machineSetup ? { GITSPACE_MACHINE_SETUP: '1' } : {}),
        GITSPACE_WORKSPACE_GENERATION: '', GITSPACE_ENVIRONMENT_PROFILE: machineSetup ? '' : current.selectedProfile,
        GITSPACE_WORKSPACE_SOURCE_COMMIT: machineSetup ? '' : definition?.sourceCommit ?? '',
        GITSPACE_LIFECYCLE_BINDINGS: JSON.stringify(machineSetup ? {} : state.bindings), GITSPACE_LIFECYCLE_OUTPUT: join(directory, 'output.json'),
        ...(ingressFile ? { GITSPACE_LIFECYCLE_INGRESS: ingressFile } : {}),
        // Git in its scripts pushes as who asked for the run, on a team machine, while they hold the workspace.
        ...(request?.principalId ? gitPersonEnvironment({ principalId: request.principalId }) : {}),
        ...serviceUrls,
      };
      await this.authority.mutateLifecycleState(current.projectId, spaceId, { op: 'start', runId });
      if (skippedOutput) await this.authority.mutateLifecycleState(current.projectId, spaceId, { op: 'append', runId, output: skippedOutput, incidents }).catch(reportTransportFailure);
      let previous = '{}';
      let dirty = false;
      let syncing = false;
      const syncBindings = (): void => {
        dirty = true;
        if (syncing || stopped) return;
        syncing = true;
        monitor = (async () => {
          while (dirty && !stopped) {
            dirty = false;
            let bindings: LifecycleBindingUpdates;
            // A write may be incomplete; only final output validation determines validity.
            try { bindings = await this.readBindings(run, redactions); } catch { continue; }
            const serialized = JSON.stringify(bindings);
            if (serialized === previous) continue;
            await this.authority.mutateLifecycleState(current.projectId, spaceId, { op: 'append', runId, output: '', bindings, incidents }).catch(reportTransportFailure);
            previous = serialized;
          }
        })().catch((error: unknown) => { failure ??= error; }).finally(() => { syncing = false; });
      };
      bindingWatcher = await run.watch('.', (_event, name) => { if (name === null || name === 'output.json') syncBindings(); });
      bindingWatcher.on('error', (error) => { failure ??= error; });
      syncBindings();
      scheduleDeadline();
      started = true;
      const execution = this.runner!.runLifecyclePlan(spaceId, phase, steps, env, {
        runId: terminalId, deadlineAt: acceptedRun.deadlineAt, redactNames: Object.keys(secretValues), ...(workingDirectory ? { directory: workingDirectory } : {}), ...(machineSetup ? { machineSetup } : {}),
        interactive: acceptedRun.interactive ?? false,
        onStarted: async () => { launched = true; await enforceStop(); },
        onOutput: async (output) => {
          const sanitized = sanitize(logPending + output);
          const retained = retainedLogCharacters;
          const safeLength = Math.max(0, sanitized.length - retained);
          logPending = sanitized.slice(safeLength);
          for (let offset = 0; offset < safeLength; offset += 16_000) {
            const chunk = sanitized.slice(offset, Math.min(safeLength, offset + 16_000));
            scriptLog.push(chunk, { at: new Date().toISOString() });
            await this.authority.mutateLifecycleState(current.projectId, spaceId, { op: 'append', runId, output: chunk, results: scriptLog.results, incidents }).catch(reportTransportFailure);
          }
        },
      });
      result = await execution;
    } catch (error) {
      // The runner connection failed after launch: the shell may have run, so its outcome is reported as unknown. A link
      // where the runner's log goes is refused before launch.
      failure = started && !result && !environmentFailure(error) && !(error instanceof ContainedPathError)
        ? new EnvironmentError('Interrupted', `The runner connection failed; the outcome of its scripts is unknown: ${error instanceof Error ? error.message : String(error)}`, { runId })
        : error;
    } finally {
      stopped = true;
      bindingWatcher?.close();
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      await stopping?.catch((error: unknown) => { failure ??= error; });
      await monitor?.catch((error) => { failure ??= error; });
      this.active.delete(runId);
    }
    let bindings: LifecycleBindingUpdates = {};
    try { bindings = await this.readBindings(run, redactions); }
    catch (error) { failure ??= error; }
    if (ingressFile && !failure && result?.exitCode === 0) {
      try { await this.registerIngress({ current, spaceId, runId, checkout, run, secretValues, signedCallers }); }
      catch (error) {
        failure = environmentFailure(error) ? error : new EnvironmentError('ExecutionFailed', `Signed caller registration failed: ${error instanceof Error ? error.message : String(error)}`, { runId });
      }
    }
    if (failure instanceof ContainedPathError) failure = new EnvironmentError('ExecutionFailed', failure.message, { runId });
    const finalLog = sanitize(logPending);
    for (let offset = 0; offset < finalLog.length; offset += 16_000) {
      const chunk = finalLog.slice(offset, offset + 16_000);
      scriptLog.push(chunk, { at: new Date().toISOString(), final: offset + 16_000 >= finalLog.length });
      await this.authority.mutateLifecycleState(current.projectId, spaceId, { op: 'append', runId, output: chunk, results: scriptLog.results, incidents }).catch(reportTransportFailure);
    }
    const exitCode = failure ? 1 : result?.exitCode ?? 1;
    const output = sanitize([skippedOutput + (result?.output ?? ''), failure ? failure instanceof Error ? failure.message : String(failure) : ''].filter(Boolean).join('\n'));
    const results = (scriptLog.results.length ? scriptLog.results : result?.steps ?? []).map((step) => ({ ...step, output: sanitize(step.output) }));
    const domainFailure = environmentFailure(failure);
    const status = domainFailure?.code === 'DeadlineExceeded' ? 'timed-out' : domainFailure?.code === 'Cancelled' ? 'cancelled' : domainFailure?.code === 'Interrupted' ? 'interrupted' : exitCode === 0 ? 'succeeded' : 'failed';
    let completed: LifecycleState;
    try {
      completed = await this.authority.mutateLifecycleState(current.projectId, spaceId, {
        op: 'finish', runId, status, exitCode, results, output, bindings, ...(domainFailure ? { failure: domainFailure } : {}), incidents,
      });
    } finally { await scratch.remove(runFolder); }
    const finalRun = completed.runs.find((run) => run.id === runId);
    if (finalRun?.failure) throw new EnvironmentError(finalRun.failure.code, finalRun.failure.message, finalRun.failure.context);
    return results.flatMap((step) => step.exitCode === null ? [] : [{ id: step.id, hash: planned.find((execution) => execution.id === step.id)!.hash, exitCode: step.exitCode, stdout: step.output, stderr: '' }]);
  }


  private async readBindings(run: ContainedFiles, secrets: readonly string[]): Promise<LifecycleBindingUpdates> {
    return parseLifecycleBindingsJson(await readRunFile(run, 'output.json') ?? '{"bindings":{}}', secrets);
  }

  /**
   * Registers the signed callers a succeeded `cloud/provision` or `workspace/materialize` run (or, with a saved revision,
   * `machine/prepare` run) wrote to `ingress.json`: one registration per workspace URL with declared routes, only while
   * those routes are approved. The routes are the project's current revision's Signed callers (`signedCallers`), or with
   * no revision re-read from the checkout's `.gitspace/services.json`. A bearer names a secret of the profile and is sent
   * as the SHA-256 of its value. Without `ingress.json`, approved routes are still registered when any sets
   * `tokens: true`, without `credentials`, so the worker keeps each URL's registered credentials and admits the
   * service's GitSpace-signed tokens; otherwise nothing is registered.
   */
  private async registerIngress(input: { current: WorkspaceEnvironmentView; spaceId: string; runId: string; checkout: string; run: ContainedFiles; secretValues: Readonly<Record<string, string>>; signedCallers: readonly ServiceIngressGroup[] | null }): Promise<void> {
    const { current, spaceId, signedCallers } = input;
    const source = await readRunFile(input.run, 'ingress.json');
    const credentials = source === null ? null : parseIngressFile(source).credentials;
    // A revision without signed callers has no route to register, whatever the checkout declares.
    const services = signedCallers === null || signedCallers.length > 0 ? await readServicesJson(input.checkout) : null;
    const declaredIn = signedCallers === null ? '.gitspace/services.json' : 'the project’s Environment revision';
    const content = signedCallers === null ? serviceIngressContent(services) : serviceIngressGroupsContent(signedCallers);
    if (content === null) {
      if (credentials && credentials.length > 0) throw new EnvironmentError('InvalidConfiguration', `ingress.json registers credentials, but ${declaredIn} declares no signed caller routes`);
      return;
    }
    const hash = await executionHash({ kind: 'ingress', command: content });
    const approved = current.lifecycle.approvals.some((approval) => approval.executionHash === hash);
    const groups = parseServiceIngressContent(content);
    if (credentials === null && (!approved || !groups.some((group) => group.routes.some((route) => route.tokens === true)))) return;
    if (!approved) {
      throw new EnvironmentError('ApprovalRequired', `The signed caller routes in ${declaredIn} need approval before credentials are registered`, { executionId: SERVICE_INGRESS_EXECUTION_ID });
    }
    const declared = parseServiceDefinitions(services);
    const definitions = signedCallers === null ? declared : signedCallerServices(signedCallers, declared);
    const hosted = (credentials ?? []).map((credential): { group: ServiceIngressGroup; credential: HostedIngressCredential } => {
      const port = credential.port ?? definitions.find((service) => service.name === credential.service)?.ports.find((item) => item.protocol === 'http')?.name;
      const group = groups.find((item) => item.service === credential.service && item.port === port);
      if (!group) throw new EnvironmentError('InvalidConfiguration', `ingress.json names ${credential.service}${port ? ` port ${port}` : ''}, which declares no ingress routes`, { service: credential.service });
      if (credential.kind === 'oidc') return { group, credential: { kind: 'oidc', issuer: credential.issuer, subjects: credential.subjects, forwardAuthorization: credential.forwardAuthorization ?? false } };
      if (credential.kind === 'jwt') return { group, credential: { kind: 'jwt', issuer: credential.issuer, keys: credential.keys, subjects: credential.subjects, forwardAuthorization: credential.forwardAuthorization ?? false } };
      const value = current.effective.secrets.includes(credential.secret) ? input.secretValues[credential.secret] : undefined;
      if (value === undefined) throw new EnvironmentError('InvalidConfiguration', `ingress.json bearer secret ${credential.secret} is not a secret of the ${current.selectedProfile} profile`, { secret: credential.secret });
      return { group, credential: { kind: 'bearer', secret: credential.secret, sha256: new Bun.CryptoHasher('sha256').update(value).digest('hex') } };
    });
    const urls = this.options.services.workspaceUrls(spaceId, definitions);
    const registrations = groups.map((group) => {
      const hostname = urls.find((url) => url.service === group.service && url.port === group.port)?.hostname;
      if (!hostname) throw new EnvironmentError('InvalidConfiguration', 'Signed callers need public service routing, which this machine does not have', { service: group.service });
      return { hostname, service: group.service, port: group.port, ...(credentials === null ? {} : { credentials: hosted.filter((item) => item.group === group).map((item) => item.credential) }) };
    });
    await this.authority.registerHostedIngress({ projectId: current.projectId, workspaceId: spaceId, runId: input.runId, ingress: content, registrations });
  }
}
