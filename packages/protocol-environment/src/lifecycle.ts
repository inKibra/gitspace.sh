import { EnvironmentError, type EnvironmentFailure } from './errors.js';
import {
  LifecycleMutationSchema, LifecyclePhaseSchema, executionHash, loadEnvironmentBundle, parseEnvironmentBundleJson, resolveEnvironmentProfile, selectLifecycleScripts,
  type EnvironmentBundle, type EffectiveEnvironmentProfile, type LifecycleBindingUpdates, type LifecycleExecution, type LifecycleMutation,
  type LifecyclePhase, type LifecycleRun, type LifecycleRunPhase, type LifecycleState, type LifecycleRunRequest,
} from './schema.js';
import type { BrowserSiteLevel } from './browser-site-level.js';
import { PROFILE_EXECUTION_PREFIX } from './machine-profiles.js';
import { SERVICE_INGRESS_EXECUTION_ID, SIGNED_CALLERS_REVISION_COMMAND, serviceIngressContent, serviceIngressGroupsContent, type ServiceIngressGroup } from './service-ingress.js';

export const LIFECYCLE_PHASES = LifecyclePhaseSchema.options;
export const BUILT_IN_CHECKS: Readonly<Record<string, string>> = {
  bun: 'bun --version', gh: 'gh --version', git: 'git --version', postgres: 'pg_isready',
  vercel: 'vercel whoami', node: 'node --version',
};
export const LIFECYCLE_PREVIEW_LIMIT = 16_384;
export const DEFAULT_LIFECYCLE_TIMEOUT_MS = 30 * 60_000;

/** Facts authenticated by the adapter, never copied from a mutation payload. */
export interface LifecycleActor {
  machineId: string;
  actorId: string;
  kind: 'browser' | 'client' | 'machine';
  lifecycleControl: boolean;
  attachment?: { attachmentId: string; generation: number };
}
/** `scope` is what a later run must match to count this run's success as already done. */
export interface LifecycleRunRecord { run: LifecycleRun; scope: string }
export interface LifecycleTransitionFacts {
  state: LifecycleState;
  /** All runs for this project. */
  runs: readonly LifecycleRunRecord[];
  actor: LifecycleActor;
  now: string;
  /** The execution hashes of machine profile checks and setup the claiming machine may run (`profileApprovalsOn`).
   * A claim of a profile's execution (id `profile:…`) reads only this, never `state.approvals`; absent, none. */
  profileApprovals?: Readonly<Record<string, true>>;
  /** The claiming machine, which a refused profile claim names: its label, and whether a person owns it (`personal`)
   * or it is the team's. Absent, the refusal says how each kind approves. */
  profileMachine?: { label: string; personal: boolean };
}

/** Why a claim is refused whose scripts or checks nobody approved yet. */
export const SCRIPTS_UNAPPROVED = 'Awaiting human approval for execution content';
/** Why a machine may not claim the checks and setup of profiles `names` yet, and who approves them where. */
function profileApprovalRequired(names: readonly string[], machine: LifecycleTransitionFacts['profileMachine']): string {
  const team = 'On team machines an Owner or Admin approves it in Settings › Machine profiles';
  const refused = `${names.join(', ')}: this machine profile version is not approved for ${machine?.label ?? 'this machine'}.`;
  if (machine === undefined) return `${refused} ${team}; on a personal machine its owner approves it in Settings › Machines`;
  return machine.personal ? `${refused} ${machine.label} is a personal machine: its owner approves the version for it in Settings › Machines` : `${refused} ${team}`;
}

export function assertLifecycleCommandAuthorized(phase: LifecycleRunPhase, actor: { lifecycleControl: boolean }): void {
  if (phase === 'cloud/destroy' && !actor.lifecycleControl) throw new EnvironmentError('PermissionDenied', 'Resource destruction requires lifecycle control authorization');
}

export function assertLifecycleRequestIdentity(request: LifecycleRunRequest, accepted: Pick<LifecycleRun, 'phase' | 'interactive'>): void {
  if (request.phase !== accepted.phase || Boolean(request.interactive) !== Boolean(accepted.interactive)) throw new EnvironmentError('RunConflict', 'Run identity already belongs to a different operation', { runId: request.runId });
}

/** Only the leading shell header can declare interactive execution. */
export function isInteractiveLifecycleScript(content: string): boolean {
  for (const line of content.split(/\r?\n/u)) {
    if (line === '# gitspace: interactive') return true;
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) return false;
  }
  return false;
}

/** Output line recording an interactive script that a run without a terminal skipped instead of executing. */
export function skippedInteractiveScriptLine(script: string): string {
  return `skipped: ${script} needs a terminal; run setup from a terminal to execute it`;
}

/** What a machine may change in an environment's lifecycle state: it claims and reports runs. Approvals, interrupting a
 * run and environment values are people's, whose role the account checks; a machine's key names no person. */
export function authorizeLifecycleMachineMutation(input: LifecycleMutation, facts: {
  machineId: string; projectId: string; machineOnline: boolean;
  attachment?: { attachmentId: string; generation: number; machineId: string; projectId: string; workspaceId: string; state: string } | null;
}): void {
  if (input.op === 'approval' || input.op === 'interrupt') throw new EnvironmentError('PermissionDenied', 'Execution approval and interrupting a run require account lifecycle control');
  if (input.op === 'value') throw new EnvironmentError('PermissionDenied', 'A machine does not set environment values; a person sets them in GitSpace');
  if (input.op !== 'claim') return;
  if (!facts.machineOnline) throw new EnvironmentError('RunnerUnavailable', 'Lifecycle execution requires an online authorized machine', { machineId: facts.machineId });
  if (input.attachment) {
    const attachment = facts.attachment;
    if (!attachment || attachment.attachmentId !== input.attachment.attachmentId || attachment.generation !== input.attachment.generation || attachment.machineId !== facts.machineId || attachment.projectId !== facts.projectId || !['attaching', 'ready'].includes(attachment.state) || input.generation !== null || !['machine/prepare', 'checks', 'workspace/materialize', 'workspace/dematerialize'].includes(input.phase)) {
      throw new EnvironmentError('PermissionDenied', 'Lifecycle attachment admission is missing or stale');
    }
    return;
  }
  const detachedPreparation = input.generation === null && (input.phase === 'machine/prepare' || input.phase === 'checks');
  if (input.phase.startsWith('cloud/') || detachedPreparation) return;
  throw new EnvironmentError('PermissionDenied', 'Lifecycle execution requires a checkout attachment on this machine', { machineId: facts.machineId, projectId: facts.projectId });
}
export interface LifecycleTransition {
  state: LifecycleState;
  changed: boolean;
  record?: LifecycleRunRecord;
  /** Runs a new claim cancelled: the newest run wins. */
  replaced?: LifecycleRunRecord[];
  /** Other runs whose bindings this mutation changed, without ending them: a successful cloud/destroy clears every
   * run's bindings, and an attachment run's retracted binding leaves its copy's earlier runs too. */
  rebound?: LifecycleRunRecord[];
  /** The bindings a successful cloud/destroy cleared (`recordedLifecycleBindings` before it ended). */
  retiredBindings?: Record<string, string>;
  log?: { runId: string; output: string };
  sharedChanged: boolean;
}

export function emptyLifecycleState(projectId: string, spaceId: string): LifecycleState {
  return { revision: 0, projectId, spaceId, bundleJson: null, selectedProfile: null, executions: [], browserOrigins: [],
    values: { global: {}, project: {}, workspace: {} }, approvals: [], policy: { automatic: false },
    bindings: {}, provisioned: null, destroyedAt: null, runs: [], claim: null };
}

/** The level each stored approval's `level` means; none counts as `full`. LEGACY: `steps` and `scripts`, see
 * `LifecycleApprovalSchema`. */
const STORED_SITE_LEVEL: Record<NonNullable<LifecycleState['approvals'][number]['level']>, BrowserSiteLevel> = { read: 'read', interact: 'interact', full: 'full', steps: 'interact', scripts: 'full' };
/** How far each level restricts agents, least first. */
const SITE_LEVEL_RANK: Record<BrowserSiteLevel, number> = { full: 0, interact: 1, read: 2 };
/** A committed origin's level, null while no approval covers it: the most restrictive level any approval of it says. */
export function browserOriginLevel(state: Pick<LifecycleState, 'approvals'>, hash: string): BrowserSiteLevel | null {
  let level: BrowserSiteLevel | null = null;
  for (const entry of state.approvals) {
    if (entry.executionHash !== hash) continue;
    const stored = STORED_SITE_LEVEL[entry.level ?? 'full'];
    if (level === null || SITE_LEVEL_RANK[stored] > SITE_LEVEL_RANK[level]) level = stored;
  }
  return level;
}
/** The approved origins and their levels. Only canonical committed origins participate; bundle previews and automatic
 * policy do not grant access. */
export function approvedBrowserSites(state: LifecycleState): { pattern: string; level: BrowserSiteLevel }[] {
  return state.browserOrigins.flatMap((entry) => { const level = browserOriginLevel(state, entry.hash); return level ? [{ pattern: entry.pattern, level }] : []; });
}
export function approvedBrowserOrigins(state: LifecycleState): string[] {
  return approvedBrowserSites(state).map((site) => site.pattern);
}
export function isLifecycleRunActive(run: Pick<LifecycleRun, 'status'>): boolean {
  return run.status === 'accepted' || run.status === 'running' || run.status === 'cancelling';
}
export function lifecycleRunOutcome(run: Pick<LifecycleRun, 'status'>): 'running' | 'failed' | 'succeeded' {
  return isLifecycleRunActive(run) ? 'running' : run.status === 'succeeded' ? 'succeeded' : 'failed';
}
/** The bindings a workspace's lifecycle record holds: its own, then each run's (an attachment's), newer over older. */
export function recordedLifecycleBindings(state: Pick<LifecycleState, 'bindings' | 'runs'>): Record<string, string> {
  return state.runs.reduceRight<Record<string, string>>((all, run) => ({ ...all, ...run.bindings }), { ...state.bindings });
}
/** A run's binding output applied to recorded bindings: a string sets the binding, null removes it. */
function applyBindingUpdates(bindings: Readonly<Record<string, string>> | undefined, updates: LifecycleBindingUpdates): Record<string, string> {
  const next = { ...bindings };
  for (const [name, value] of Object.entries(updates)) {
    if (value === null) delete next[name];
    else next[name] = value;
  }
  return next;
}
export interface LifecycleProjectionScope { profile: string; machineId?: string; generation?: number | null }

export function lifecycleRunMatchesScope(run: LifecycleRun, scope: LifecycleProjectionScope): boolean {
  if (run.phase === 'machine/prepare' || run.phase === 'checks') {
    if (run.profile !== scope.profile || scope.machineId !== undefined && run.machineId !== scope.machineId) return false;
  }
  return !((run.phase.startsWith('workspace/') || run.phase === 'checks') && scope.generation != null && run.generation !== scope.generation);
}

export function latestLifecycleRun(state: Pick<LifecycleState, 'runs'>, phase: LifecycleRunPhase, scope?: LifecycleProjectionScope): LifecycleRun | undefined {
  let latest: LifecycleRun | undefined;
  for (const run of state.runs) {
    if (run.phase !== phase) continue;
    if (scope && !lifecycleRunMatchesScope(run, scope)) continue;
    if (!latest || run.startedAt > latest.startedAt) latest = run;
  }
  return latest;
}

export function latestExecutionRun(state: Pick<LifecycleState, 'runs'>, executionHash: string, scope?: LifecycleProjectionScope): LifecycleRun | undefined {
  let latest: LifecycleRun | undefined;
  for (const run of state.runs) {
    if (!run.executionHashes.includes(executionHash) || scope && !lifecycleRunMatchesScope(run, scope)) continue;
    if (!latest || run.startedAt > latest.startedAt) latest = run;
  }
  return latest;
}
/** The phases a project's machine profiles supply once its saved Environment revision replaces the repository's
 * lifecycle: their checks and their setup scripts. Every other phase runs the repository's `.gitspace/lifecycle`
 * scripts. */
export const PROFILE_LIFECYCLE_PHASES = ['machine/prepare', 'checks'] as const satisfies readonly LifecycleRunPhase[];
/** Whether a workspace no longer runs its repository's `.gitspace/lifecycle` scripts: its project's lifecycle is
 * retired (`lifecycleRetiredAt`, set by the first saved or approved Environment revision) and the workspace holds no
 * live resources a `cloud/provision` run recorded, which keep the repository's `cloud/destroy`. */
export function workspaceLifecycleRetired(state: Pick<LifecycleState, 'provisioned' | 'destroyedAt'>, lifecycleRetiredAt: number | null): boolean {
  return lifecycleRetiredAt !== null && !(state.provisioned !== null && state.destroyedAt === null);
}
export function lifecyclePhaseRetired(phase: LifecycleRunPhase, retired: boolean): boolean {
  return retired && !PROFILE_LIFECYCLE_PHASES.some((kept) => kept === phase);
}
/** Why a retired workspace refuses a run of `phase` (`lifecyclePhaseRetired`). */
export function retiredLifecyclePhaseError(phase: LifecycleRunPhase): EnvironmentError {
  return new EnvironmentError('PreconditionFailed', `This project's Environment replaced the repository's lifecycle scripts, so ${phase} no longer runs; only checks and machine/prepare from its machine profiles run`, { phase });
}
export function environmentPreparationPhases(phase: LifecyclePhase, detached: boolean): readonly LifecycleRunPhase[] {
  return phase === 'cloud/provision' || detached ? ['machine/prepare', 'checks', phase, ...(phase === 'cloud/provision' ? ['workspace/materialize' as const] : [])] : [phase];
}
export function effectiveEnvironmentValues(bundle: EnvironmentBundle, profile: EffectiveEnvironmentProfile, values: LifecycleState['values']): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of profile.values) {
    const value = values.workspace[name] ?? values.project[name] ?? values.global[name] ?? bundle.values[name]?.default;
    if (value !== undefined) result[name] = value;
  }
  return result;
}

/** Every checkout reader derives executions here: a hash approved from one checkout's view is the hash
 * any runner recomputes from identical `.gitspace/lifecycle/<phase>/<file>` content. The signed-caller routes are one
 * `ingress` execution, approved like a script and never run: a project's current saved revision's Signed callers, or
 * with no revision (`signedCallers` null) those `.gitspace/services.json` declares. Equal routes hash equally from either. */
export async function deriveLifecycleExecutions(input: {
  bundle: EnvironmentBundle;
  selectedProfile: string;
  /** Entry names directly inside `.gitspace/lifecycle/<phase>`; absent directories list nothing. */
  list(phase: LifecyclePhase): Promise<readonly string[]>;
  read(phase: LifecyclePhase, fileName: string): Promise<{ command: string; content: string }>;
  /** `.gitspace/services.json`, or null when absent; not read when `signedCallers` is set. */
  services(): Promise<string | null>;
  /** The current saved revision's Signed callers; null while the project has no saved revision. */
  signedCallers: readonly ServiceIngressGroup[] | null;
}): Promise<LifecycleExecution[]> {
  const { bundle, selectedProfile } = input;
  const checks = await Promise.all(resolveEnvironmentProfile(bundle, selectedProfile).checks.map(async (id): Promise<LifecycleExecution> => {
    const definition = bundle.checks[id]!;
    const command = definition.kind === 'built-in' ? BUILT_IN_CHECKS[definition.check] : definition.command;
    if (!command) throw new EnvironmentError('InvalidConfiguration', `Unknown built-in environment check: ${id}`, { checkId: id });
    const label = definition.kind === 'built-in' ? definition.label ?? definition.check : definition.label;
    return { id, kind: 'check', label, command, hash: await executionHash({ kind: 'check', command }), phase: null, fileName: null, content: command };
  }));
  const profiles = new Set(Object.keys(bundle.profiles));
  const scripts = await Promise.all(LIFECYCLE_PHASES.map(async (phase) => Promise.all(
    selectLifecycleScripts(await input.list(phase), selectedProfile, profiles).map(async ({ fileName }): Promise<LifecycleExecution> => {
      const { command, content } = await input.read(phase, fileName);
      return { id: `${phase}:${fileName}`, kind: 'script', label: fileName, command, hash: await executionHash({ kind: 'script', command: content }), phase, fileName, content };
    }),
  )));
  const ingress = input.signedCallers === null ? serviceIngressContent(await input.services()) : serviceIngressGroupsContent(input.signedCallers);
  const declared: LifecycleExecution[] = ingress === null ? [] : [{
    id: SERVICE_INGRESS_EXECUTION_ID, kind: 'ingress', label: 'Signed callers', command: input.signedCallers === null ? '.gitspace/services.json' : SIGNED_CALLERS_REVISION_COMMAND,
    hash: await executionHash({ kind: 'ingress', command: ingress }), phase: null, fileName: null, content: ingress,
  }];
  return [...checks, ...scripts.flat(), ...declared];
}
/** A browser site of the workspace. With no saved Environment revision approval reads the committed HEAD, so a site
 * only the working copy declares is `uncommitted`: it cannot be approved until it is committed. A project with a saved
 * revision declares its sites there only, and has no `uncommitted` site. */
export type BrowserSiteView =
  | { pattern: string; state: 'approved'; hash: string; level: BrowserSiteLevel }
  | { pattern: string; state: 'needs-approval'; hash: string }
  | { pattern: string; state: 'uncommitted' };
/** The workspace's lifecycle executions with whether each is interactive and the widest scope approving it. */
export function environmentExecutionViews(lifecycle: LifecycleState) {
  return lifecycle.executions.map((execution) => ({
    ...execution,
    ...(execution.kind === 'script' ? { interactive: isInteractiveLifecycleScript(execution.content) } : {}),
    approval: lifecycle.approvals.find((entry) => entry.executionHash === execution.hash && entry.scope === 'project')?.scope
      ?? lifecycle.approvals.find((entry) => entry.executionHash === execution.hash && entry.scope === 'workspace')?.scope ?? null,
  }));
}
/** `browserOriginsRevision`: the project's current saved Environment revision, which declares the browser origins;
 * null while it has none and the committed `.gitspace/bundle.json` declares them. `lifecycleRetired`:
 * `workspaceLifecycleRetired` for this workspace. */
export function projectEnvironmentState(lifecycle: LifecycleState, browserOriginsRevision: number | null, lifecycleRetired: boolean) {
  const bundle = lifecycle.bundleJson === null ? loadEnvironmentBundle({ version: 1, profiles: { base: {} } }) : parseEnvironmentBundleJson(lifecycle.bundleJson);
  const selectedProfile = lifecycle.selectedProfile ?? bundle.defaultProfile;
  const effective = resolveEnvironmentProfile(bundle, selectedProfile);
  const workingCopy = browserOriginsRevision === null ? bundle.browser.origins : [];
  return {
    projectId: lifecycle.projectId, spaceId: lifecycle.spaceId, bundleJson: lifecycle.bundleJson ?? JSON.stringify(bundle), selectedProfile, effective,
    values: { ...lifecycle.values, effective: effectiveEnvironmentValues(bundle, effective, lifecycle.values) },
    executions: environmentExecutionViews(lifecycle),
    browserOriginsRevision, lifecycleRetired,
    browserSites: [
      ...lifecycle.browserOrigins.map(({ pattern, hash }): BrowserSiteView => {
        const level = browserOriginLevel(lifecycle, hash);
        return level ? { pattern, state: 'approved', hash, level } : { pattern, state: 'needs-approval', hash };
      }),
      ...workingCopy.filter((pattern) => !lifecycle.browserOrigins.some((entry) => entry.pattern === pattern)).map((pattern): BrowserSiteView => ({ pattern, state: 'uncommitted' })),
    ],
    runs: lifecycle.runs, lifecycle,
  };
}
const MISSING_SECRET = /^Required environment secret (\S+) is missing$/u;
/** The secret whose absence refused a run before it started, from the refusal's words, which are what a machine reports
 * of a setup step (`assertEnvironmentExecutionReady`); null for any other error. */
export function missingSecret(error: string): string | null {
  return MISSING_SECRET.exec(error)?.[1] ?? null;
}
export function assertEnvironmentExecutionReady(input: {
  phase: LifecycleRunPhase; state: LifecycleState; bundle: EnvironmentBundle; effective: EffectiveEnvironmentProfile;
  values: Readonly<Record<string, string>>; configuredSecrets: readonly string[]; executionCount: number;
  holder: boolean; detached: boolean; runnerAvailable: boolean; attachment?: boolean;
}): void {
  if (!input.holder && !input.detached) throw new EnvironmentError('PermissionDenied', 'Lifecycle execution requires a checkout held by this authorized runner');
  if (input.detached && !input.attachment && (input.phase.startsWith('workspace/') || input.phase === 'cloud/provision')) throw new EnvironmentError('PreconditionFailed', 'Detached recovery cannot provision or materialize a workspace');
  if (!input.runnerAvailable) throw new EnvironmentError('RunnerUnavailable', 'Workspace Hub lifecycle execution is unavailable');
  if (!input.executionCount) return;
  for (const name of [...input.effective.values, ...input.effective.secrets]) {
    if (/^(?:PATH|HOME|ENV|BASH_ENV|SHELLOPTS|NODE_OPTIONS|BUN_OPTIONS|RUBYOPT|PYTHONPATH|LD_.+|DYLD_.+|GIT_CONFIG.*|GITSPACE_.+)$/u.test(name)) throw new EnvironmentError('InvalidConfiguration', `Environment name ${name} is reserved for the trusted lifecycle runner`, { name });
  }
  for (const name of input.effective.values) if (input.bundle.values[name]?.required && !input.values[name]) throw new EnvironmentError('MissingValue', `Required environment value ${name} is missing`, { name });
  for (const name of input.effective.secrets) if (!input.configuredSecrets.includes(name)) throw new EnvironmentError('MissingSecret', `Required environment secret ${name} is missing`, { name });
}
/** `output` without credentials matched by pattern (private keys, bearer and basic headers, `token=`-style assignments,
 * URL passwords, well-known token formats). Known delivered values are redacted by the caller (`redactKnown`). */
export function sanitizeLifecycleOutput(output: string): string {
  return output.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gu, '[REDACTED PRIVATE KEY]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/giu, '$1 [REDACTED]')
    .replace(/((?:password|secret|token|api[_-]?key|credential)\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s&,;]+)/giu, '$1[REDACTED]')
    .replace(/(:\/\/[^/\s:@]+:)[^/\s@]+@/gu, '$1[REDACTED]@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/gu, '[REDACTED]');
}
function sameHashes(a: readonly string[], b: readonly string[]): boolean {
  const hashes = new Set(a);
  return hashes.size === new Set(b).size && b.every((hash) => hashes.has(hash));
}
export function lifecycleRunScope(input: { phase: LifecycleRunPhase; profile: string; executionHashes: readonly string[]; generation: number | null; attachment?: { attachmentId: string; generation: number } }, machineId: string, spaceId: string): string {
  if (input.attachment) return JSON.stringify(['attachment', input.attachment.attachmentId, input.attachment.generation, input.phase, input.profile, [...new Set(input.executionHashes)].sort()]);
  return input.phase === 'machine/prepare' ? JSON.stringify([input.phase, machineId, input.profile, [...new Set(input.executionHashes)].sort()])
    : input.phase.startsWith('cloud/') ? JSON.stringify(['cloud', spaceId]) : JSON.stringify([input.phase, spaceId, input.generation]);
}
export function lifecycleStopReason(run: LifecycleRun, now: string): EnvironmentFailure | null {
  if (run.cancelRequestedAt) return { code: 'Cancelled', message: 'Lifecycle cancellation was explicitly requested', context: { runId: run.id } };
  if (now >= run.deadlineAt) return { code: 'DeadlineExceeded', message: 'Lifecycle deadline elapsed', context: { runId: run.id, deadlineAt: run.deadlineAt } };
  return null;
}

/** Decides effects without a database, process, clock, network, or browser dependency. */
export function transitionLifecycle(facts: LifecycleTransitionFacts, candidate: LifecycleMutation): LifecycleTransition {
  const parsed = LifecycleMutationSchema.safeParse(candidate);
  if (!parsed.success) throw new EnvironmentError('InvalidConfiguration', 'Invalid lifecycle mutation', { detail: parsed.error.message });
  const input = parsed.data;
  const { actor, now } = facts;
  if (!actor.actorId || !actor.machineId) throw new EnvironmentError('PermissionDenied', 'A verified lifecycle actor is required');
  const state: LifecycleState = { ...facts.state, claim: null };
  let record: LifecycleRunRecord | undefined;
  const replaced: LifecycleRunRecord[] = [];
  const rebound: LifecycleRunRecord[] = [];
  let retiredBindings: Record<string, string> | undefined;
  let log: LifecycleTransition['log'];
  let sharedChanged = false;
  const owned = (runId: string): LifecycleRunRecord => {
    const found = facts.runs.find((entry) => entry.run.id === runId && entry.run.spaceId === state.spaceId);
    if (!found) throw new EnvironmentError('NotFound', 'Lifecycle run does not belong to this workspace', { runId });
    return { ...found, run: { ...found.run } };
  };
  /** The run's own machine reporting progress. A report on a run that already ended (cancelled while offline, replaced) changes nothing. */
  const reported = (runId: string): LifecycleRunRecord | null => {
    const found = owned(runId);
    if (found.run.machineId !== actor.machineId) throw new EnvironmentError('PermissionDenied', 'Only the run\'s machine reports its progress', { runId });
    return isLifecycleRunActive(found.run) ? found : null;
  };
  const unchanged: LifecycleTransition = { state, changed: false, sharedChanged: false };
  /** A run's binding output lands in the workspace's bindings, or an attachment run's own. A key an attachment run
   * retracts also leaves the earlier runs of its copy, which the machine reads together. */
  const bind = (target: LifecycleRun, updates: LifecycleBindingUpdates): void => {
    const attachment = target.attachment;
    if (!attachment) { state.bindings = applyBindingUpdates(state.bindings, updates); return; }
    target.bindings = applyBindingUpdates(target.bindings, updates);
    const retracted = Object.fromEntries(Object.entries(updates).filter(([, value]) => value === null));
    for (const entry of facts.runs) {
      const run = entry.run;
      if (run.id === target.id || run.spaceId !== state.spaceId || run.attachment?.attachmentId !== attachment.attachmentId || run.attachment.generation !== attachment.generation) continue;
      if (!Object.keys(retracted).some((name) => run.bindings && Object.hasOwn(run.bindings, name))) continue;
      rebound.push({ ...entry, run: { ...run, bindings: applyBindingUpdates(run.bindings, retracted) } });
    }
  };
  switch (input.op) {
    case 'configure': {
      const bundle = parseEnvironmentBundleJson(input.bundleJson);
      if (state.selectedProfile !== null) resolveEnvironmentProfile(bundle, state.selectedProfile);
      state.bundleJson = JSON.stringify(bundle);
      state.selectedProfile ??= bundle.defaultProfile;
      if (input.executions) state.executions = input.executions;
      break;
    }
    case 'profile': {
      if (!state.bundleJson) throw new EnvironmentError('PreconditionFailed', 'Configure the repository environment first');
      resolveEnvironmentProfile(parseEnvironmentBundleJson(state.bundleJson), input.profile);
      state.selectedProfile = input.profile;
      break;
    }
    case 'value': {
      if (input.scope === 'global') throw new EnvironmentError('PermissionDenied', 'Global values require the account authority');
      const values = { ...state.values[input.scope] };
      if (input.value === null) delete values[input.name]; else values[input.name] = input.value;
      state.values = { ...state.values, [input.scope]: values };
      sharedChanged = input.scope === 'project';
      break;
    }
    case 'approval': {
      if (!actor.lifecycleControl) throw new EnvironmentError('PermissionDenied', 'Execution approval requires lifecycle control authorization');
      const origin = state.browserOrigins.some((entry) => entry.hash === input.executionHash);
      if (input.approved && !origin && !state.executions.some((entry) => entry.hash === input.executionHash)) throw new EnvironmentError('ContentChanged', 'Refresh the environment and review current content before approving');
      if (input.level && (!input.approved || !origin)) throw new EnvironmentError('InvalidConfiguration', 'Only an approved browser site has a level');
      state.approvals = state.approvals.filter((entry) => entry.scope !== input.scope || entry.executionHash !== input.executionHash);
      if (input.approved) state.approvals.push({ scope: input.scope, executionHash: input.executionHash, approvedAt: now, approvedBy: actor.actorId, ...(origin ? { level: input.level ?? 'full' } : {}) });
      sharedChanged = input.scope === 'project';
      break;
    }
    case 'policy': state.policy = { automatic: input.automatic }; break;
    case 'claim': {
      if (input.attachment && (actor.attachment?.attachmentId !== input.attachment.attachmentId || actor.attachment.generation !== input.attachment.generation)) throw new EnvironmentError('PermissionDenied', 'Attachment lifecycle claim lacks authenticated admission');
      // Without a terminal, interactive scripts are skipped rather than executed, so they are neither claimed nor approval-gated.
      const executionHashes = input.interactive ? input.executionHashes : input.executionHashes.filter((hash) => !state.executions.some((execution) => execution.kind === 'script' && execution.hash === hash && isInteractiveLifecycleScript(execution.content)));
      const existing = facts.runs.find((entry) => entry.run.id === input.runId);
      if (existing) {
        const run = existing.run;
        if (JSON.stringify(run.attachment) !== JSON.stringify(input.attachment)) throw new EnvironmentError('RunConflict', 'Run identity belongs to another attachment');
        if (run.spaceId !== state.spaceId || run.phase !== input.phase || Boolean(run.interactive) !== Boolean(input.interactive) || run.profile !== input.profile || run.generation !== input.generation || !sameHashes(run.executionHashes, executionHashes)) throw new EnvironmentError('RunConflict', 'Run identity already belongs to a different operation', { runId: input.runId });
        return { state: { ...state, claim: { runId: run.id, status: 'existing', reason: null } }, changed: false, sharedChanged: false };
      }
      const scope = lifecycleRunScope({ ...input, executionHashes }, actor.machineId, state.spaceId);
      // A profile's checks and setup run where its version is approved for the machine; hash approvals do not count.
      const fromProfile = new Map(state.executions.filter((execution) => execution.id.startsWith(PROFILE_EXECUTION_PREFIX)).map((execution) => [execution.hash, execution.label]));
      const unapprovedProfile = executionHashes.filter((hash) => fromProfile.has(hash) && facts.profileApprovals?.[hash] !== true);
      if (unapprovedProfile.length) throw new EnvironmentError('ApprovalRequired', profileApprovalRequired([...new Set(unapprovedProfile.flatMap((hash) => fromProfile.get(hash) ?? []))], facts.profileMachine));
      if (executionHashes.some((hash) => !fromProfile.has(hash) && !state.approvals.some((approval) => approval.executionHash === hash))) throw new EnvironmentError('ApprovalRequired', SCRIPTS_UNAPPROVED);
      if (input.phase === 'checks' && input.interactive) throw new EnvironmentError('InvalidConfiguration', 'Environment checks cannot run interactively');
      const deadlineAt = new Date(input.deadlineAt === undefined ? Date.parse(now) + DEFAULT_LIFECYCLE_TIMEOUT_MS : Date.parse(input.deadlineAt)).toISOString();
      if (deadlineAt <= now) throw new EnvironmentError('DeadlineExceeded', 'Lifecycle deadline has already elapsed', { deadlineAt });
      const skipped = !input.rerun && (input.phase === 'cloud/provision' && state.provisioned !== null || input.phase === 'cloud/destroy' && state.destroyedAt !== null || !input.phase.startsWith('cloud/') && input.phase !== 'checks' && facts.runs.some((entry) => entry.scope === scope && entry.run.status === 'succeeded'));
      const run: LifecycleRun = { id: input.runId, projectId: state.projectId, spaceId: state.spaceId, phase: input.phase,
        status: skipped ? 'succeeded' : 'accepted', profile: input.profile, machineId: actor.machineId, generation: input.generation,
        interactive: input.interactive ?? false,
        ...(input.attachment ? { attachment: input.attachment } : {}),
        executionHashes, terminalName: input.terminalName ?? null, results: [], output: '',
        exitCode: skipped ? 0 : null, startedAt: now, finishedAt: skipped ? now : null, deadlineAt, cancelRequestedAt: null, failure: null, incidents: [] };
      record = { run, scope };
      // A new run replaces the workspace's running run of the same phase: that run is cancelled and its machine stops it.
      if (!skipped) for (const entry of facts.runs) {
        if (entry.run.spaceId !== state.spaceId || entry.run.phase !== input.phase || !isLifecycleRunActive(entry.run) || entry.run.cancelRequestedAt) continue;
        replaced.push({ ...entry, run: { ...entry.run, status: 'cancelling', cancelRequestedAt: now } });
      }
      state.claim = { runId: run.id, status: skipped ? 'skipped' : 'claimed', reason: skipped ? 'This lifecycle scope already succeeded' : null };
      break;
    }
    case 'start': {
      const found = reported(input.runId);
      if (!found || found.run.status !== 'accepted') throw new EnvironmentError('RunConflict', 'Only an accepted lifecycle run may start', { runId: input.runId });
      const stop = lifecycleStopReason(found.run, now);
      if (stop) throw new EnvironmentError(stop.code, stop.message, stop.context);
      record = found;
      record.run.status = 'running';
      break;
    }
    case 'cancel': {
      record = owned(input.runId);
      if (!isLifecycleRunActive(record.run) || record.run.cancelRequestedAt) return { state, changed: false, sharedChanged: false };
      record.run.status = 'cancelling';
      record.run.cancelRequestedAt = now;
      break;
    }
    case 'append': {
      const found = reported(input.runId);
      if (!found) return unchanged;
      record = found;
      if (input.incidents) record.run.incidents = [...record.run.incidents, ...input.incidents.filter((incident) => !record!.run.incidents.some((entry) => entry.id === incident.id))];
      const output = sanitizeLifecycleOutput(input.output);
      record.run.output = (record.run.output + output).slice(-LIFECYCLE_PREVIEW_LIMIT);
      if (input.results) record.run.results = input.results.map((result) => ({ ...result, output: sanitizeLifecycleOutput(result.output).slice(-LIFECYCLE_PREVIEW_LIMIT) }));
      log = { runId: input.runId, output };
      if (input.bindings) bind(record.run, input.bindings);
      break;
    }
    case 'finish': {
      const found = reported(input.runId);
      if (!found) return unchanged;
      record = found;
      if (input.incidents) record.run.incidents = [...record.run.incidents, ...input.incidents.filter((incident) => !record!.run.incidents.some((entry) => entry.id === incident.id))];
      if ((input.status === 'succeeded') !== (input.exitCode === 0)) throw new EnvironmentError('InvalidConfiguration', 'Lifecycle status must agree with its exit code');
      const stop = lifecycleStopReason(record.run, now);
      const failure: EnvironmentFailure | null = stop ?? input.failure ?? (input.status === 'succeeded' ? null : { code: input.status === 'interrupted' ? 'Interrupted' : input.status === 'cancelled' ? 'Cancelled' : input.status === 'timed-out' ? 'DeadlineExceeded' : 'ExecutionFailed', message: `Lifecycle ${record.run.phase} ${input.status}`, context: { runId: input.runId, exitCode: String(input.exitCode) } });
      const status = failure?.code === 'Cancelled' ? 'cancelled' : failure?.code === 'DeadlineExceeded' ? 'timed-out' : failure && input.status === 'succeeded' ? 'failed' : input.status;
      const output = sanitizeLifecycleOutput(input.output || input.results.map((result) => result.output).join('\n'));
      if (output && !record.run.output.endsWith(output) && !output.endsWith(record.run.output)) log = { runId: input.runId, output };
      else if (!record.run.output && output) log = { runId: input.runId, output };
      record.run = { ...record.run, status, failure, finishedAt: now, exitCode: failure ? input.exitCode || 1 : 0,
        results: (input.results.length ? input.results : record.run.results).map((result) => ({ ...result, output: sanitizeLifecycleOutput(result.output).slice(-LIFECYCLE_PREVIEW_LIMIT) })), output: output ? output.slice(-LIFECYCLE_PREVIEW_LIMIT) : record.run.output };
      if (failure) record.run.incidents = [...record.run.incidents, { id: `${record.run.id}:failure`, kind: 'domain', occurredAt: now, message: failure.message, failure }];
      bind(record.run, input.bindings);
      if (status === 'succeeded' && record.run.phase === 'cloud/provision') {
        state.provisioned = { runId: record.run.id, profile: record.run.profile, executionHashes: record.run.executionHashes, machineId: record.run.machineId, completedAt: now };
        state.destroyedAt = null;
      }
      if (status === 'succeeded' && record.run.phase === 'cloud/destroy') {
        state.destroyedAt = now;
        state.policy = { automatic: false };
        // The destroyed resources' bindings go with them: the next provision starts from none.
        const destroyed = record.run;
        retiredBindings = recordedLifecycleBindings({ bindings: state.bindings, runs: [destroyed, ...state.runs.filter((run) => run.id !== destroyed.id)] });
        state.bindings = {};
        if (destroyed.bindings) destroyed.bindings = {};
        for (const entry of facts.runs) {
          if (entry.run.id === destroyed.id || entry.run.spaceId !== state.spaceId || !entry.run.bindings || Object.keys(entry.run.bindings).length === 0) continue;
          rebound.push({ ...entry, run: { ...entry.run, bindings: {} } });
        }
      }
      break;
    }
    case 'interrupt': {
      // The run's machine is gone or unreachable: the run ends here and its effects are reported as unknown.
      record = owned(input.runId);
      const run = record.run;
      if (!actor.lifecycleControl) throw new EnvironmentError('PermissionDenied', 'Interrupting a run requires lifecycle control');
      if (!isLifecycleRunActive(run)) return { state, changed: false, sharedChanged: false };
      const message = `${input.reason}; the outcome of its scripts is unknown`;
      record.run = { ...run, status: 'interrupted', finishedAt: now, exitCode: 1, failure: { code: 'Interrupted', message, context: { runId: input.runId } } };
      record.run.incidents = [...record.run.incidents, { id: `${record.run.id}:interrupted`, kind: 'domain', occurredAt: now, message, failure: record.run.failure }];
      break;
    }
  }
  if (record) state.runs = [record.run, ...state.runs.filter((run) => run.id !== record.run.id)];
  for (const entry of [...replaced, ...rebound]) state.runs = state.runs.map((run) => run.id === entry.run.id ? entry.run : run);
  state.revision += 1;
  return { state, changed: true, record, replaced, rebound, retiredBindings, log, sharedChanged };
}
