import type { DeploymentStatusView, LaunchProgressView, LaunchSourceView, ReleaseStatus, ReleaseTarget } from '@gitspace/protocol';
import type { BadgeProps } from '@gitspace/ui';

/** One release as the machine reports it; the wire shape, not the zod one. */
export type ReleaseRecordView = DeploymentStatusView['releases'][number];

export const RELEASE_TARGETS: readonly ReleaseTarget[] = ['worker', 'machine', 'frontend'];
export const RELEASE_TARGET_LABEL: Record<ReleaseTarget, string> = { worker: 'Worker', machine: 'Machine', frontend: 'Frontend' };
export const RELEASE_STATUS_COLOR: Record<ReleaseStatus, NonNullable<BadgeProps['color']>> = { pending: 'amber', applied: 'green', failed: 'red', skipped: 'gray' };
/** `skipped` is a target the release was never launched to. */
export const RELEASE_STATUS_LABEL: Record<ReleaseStatus, string> = { pending: 'pending', applied: 'applied', failed: 'failed', skipped: 'not launched' };

/** Whether the account is a direct install, which upgrades by deploying a new release with its kit: it launches to
 * machines only, and has no Back to default. An account that does not say upgrades by launching. */
export function installManaged(status: DeploymentStatusView | null | undefined): boolean {
  return status?.upgrades === 'install';
}

/** The targets a launch offers: every target, or machines only on a direct install. */
export function launchTargets(status: DeploymentStatusView | null | undefined): readonly ReleaseTarget[] {
  return installManaged(status) ? ['machine'] : RELEASE_TARGETS;
}

/** `channel:<version>` shas name our build; git shas are shown truncated. */
export function shortSha(sha: string): string {
  return sha.startsWith('channel:') ? sha.slice('channel:'.length) : sha.slice(0, 10);
}

/** The release selected for one account-owned target; null follows the default release. */
export function desiredLabel(status: DeploymentStatusView, target: ReleaseTarget): string {
  const sha = status.desired[target] ?? status.defaultRelease;
  if (sha === null) return 'No release yet';
  const label = status.releases.find((release) => release.sha === sha)?.label ?? shortSha(sha);
  return status.desired[target] === null ? `${label} (default)` : label;
}

/** Where a release came from, in words: its workspace commit and uncommitted files, the GitSpace project's branch and
 * commit, or the published release by its tag. */
export function releaseSourceText(source: ReleaseRecordView['source']): string {
  if (!source) return 'source not recorded';
  if (source.kind === 'release') return `published ${source.tag ?? shortSha(source.pin)}, built by GitHub`;
  if (source.kind === 'canonical') return `${source.branch ?? 'canonical'} @ ${shortSha(source.commit)}`;
  const changes = source.uncommittedFiles === null ? '' : source.uncommittedFiles === 0 ? ', no uncommitted changes' : ` + ${source.uncommittedFiles} uncommitted`;
  return `workspace ${source.workspaceId} @ ${shortSha(source.commit)}${changes}`;
}

/** Newest release built from a workspace, or null when it never launched. */
export function workspaceRelease(status: DeploymentStatusView, workspaceId: string): ReleaseRecordView | null {
  let newest: ReleaseRecordView | null = null;
  for (const release of status.releases) {
    if (release.source?.kind !== 'workspace' || release.source.workspaceId !== workspaceId) continue;
    if (!newest || release.createdAt > newest.createdAt) newest = release;
  }
  return newest;
}

function fleetRollup(label: string, entries: ReleaseStatus[]): { status: ReleaseStatus; text: string } {
  if (entries.length === 0) return { status: 'pending', text: `${label} · waiting` };
  if (entries.includes('failed')) return { status: 'failed', text: `${label} · ${entries.filter((status) => status === 'failed').length} failed` };
  const applied = entries.filter((status) => status === 'applied').length;
  return applied === entries.length
    ? { status: 'applied', text: `${label} · ${applied} applied` }
    : { status: 'pending', text: `${label} · ${applied}/${entries.length} applied` };
}

/** Historical outcomes for this release, including machines that have since left the fleet. */
export function machineRollup(record: ReleaseRecordView): { status: ReleaseStatus; text: string } {
  return fleetRollup('Machines', Object.values(record.status.machines));
}

/** A release by its label, or its short sha when the account has no record of it. */
export function releaseLabel(status: DeploymentStatusView, sha: string): string {
  return status.releases.find((release) => release.sha === sha)?.label ?? shortSha(sha);
}

/** One machine's release as a person reads it: the release it runs, then its update to the release it is asked to
 * follow when it runs another (`Updating to …`, or `Update to … failed: <reason>` as `warning`). A machine with no
 * update shows its admission instead: blocked with its reason, or updating. */
export function machineReleaseText(status: DeploymentStatusView | null, machineId: string): { text: string; tone: 'muted' | 'warning' } {
  const { running, state, to, reason } = machineUpdate(status, machineId);
  const on = running === null ? 'Release unknown' : `On ${running}`;
  if (state === 'failed') return { text: to === null ? `${on} · update failed${reason ? `: ${reason}` : ''}` : `${on} · Update to ${to} failed: ${reason ?? 'the machine reported no reason'}`, tone: 'warning' };
  if (state === 'updating') return { text: to === null ? `${on} · updating` : `${on} · Updating to ${to}…`, tone: 'muted' };
  return { text: on, tone: 'muted' };
}

/** The release a machine runs (`running`, null when unknown), whether it is another than machines are asked to run
 * (`outdated`), and its update: `to` null when the machine names no release, `reason` null when it gave none. */
export interface MachineUpdate { running: string | null; outdated: boolean; state: 'failed' | 'updating' | null; to: string | null; reason: string | null }
export function machineUpdate(status: DeploymentStatusView | null, machineId: string): MachineUpdate {
  if (status === null) return { running: null, outdated: false, state: null, to: null, reason: null };
  const execution = status.machineExecution?.[machineId];
  const sha = execution?.runningSha ?? status.current.machines[machineId]?.sha ?? null;
  const wanted = execution?.targetSha ?? status.desired.machine ?? status.defaultRelease;
  const update = execution?.update;
  const state = update?.state === 'failed' || update?.state === 'updating' ? update.state
    : execution?.admission === 'blocked' ? 'failed' : execution?.admission === 'updating' ? 'updating' : null;
  const named = update !== undefined && update !== null && update.state === state;
  return {
    running: sha === null ? null : releaseLabel(status, sha), outdated: sha !== null && wanted !== null && sha !== wanted, state,
    to: named ? releaseLabel(status, update.sha) : null, reason: (named ? update.error : execution?.error) ?? null,
  };
}

/**
 * Whether the fleet is still moving toward `desired`: a launched target has
 * not applied yet, or a current fleet member that reported in still runs another
 * sha and has not failed the swap. Historical results do not add fleet members.
 */
export function converging(status: DeploymentStatusView): boolean {
  for (const target of ['worker', 'frontend'] as const) {
    const sha = status.desired[target] ?? status.defaultRelease;
    const record = sha === null ? null : status.releases.find((release) => release.sha === sha);
    if (record?.status[target] === 'pending') return true;
    if (target === 'worker' && status.current.worker.sha !== sha && record?.status.worker !== 'failed') return true;
  }
  const sha = status.desired.machine ?? status.defaultRelease;
  const record = sha === null ? null : status.releases.find((release) => release.sha === sha);
  for (const [machineId, running] of Object.entries(status.current.machines)) {
    const state = record?.status.machines[machineId];
    if (state !== 'failed' && (running.sha !== sha || state === 'pending')) return true;
  }
  return false;
}

/** One progress line of a launch, as the `deployment` fact events deliver it. */
export interface LaunchLogEntry { phase: string; message: string; at: string }

/**
 * A launch as this browser follows it: `deployment.status.launch` seeds it,
 * fact events append to it, and the browser adds `restart` / `reload` once the
 * machine swaps. `status` and `error` mirror the machine's view.
 */
export interface LaunchTrack {
  launchId: string;
  source: LaunchSourceView;
  targets: readonly ReleaseTarget[];
  sha: string | null;
  status: LaunchProgressView['status'];
  error: string | null;
  log: LaunchLogEntry[];
}

export function launchTrackFrom(launch: LaunchProgressView): LaunchTrack {
  return { launchId: launch.launchId, source: launch.source, targets: launch.targets, sha: launch.sha, status: launch.status, error: launch.error, log: [{ phase: launch.phase, message: launch.message, at: launch.updatedAt }] };
}

/** Launcher phases in the order they happen; build and upload interleave per target and share a rank. `restart` / `reload` are appended by the browser. */
const LAUNCH_PHASE_RANK: Record<string, number> = { queued: 0, install: 1, build: 2, upload: 2, stage: 3, launch: 4, launched: 5, restart: 6, reload: 7 };

/** The furthest progress line (latest among equals): polls and events interleave, so the log is not phase-ordered. */
export function latestLaunchProgress(track: LaunchTrack): LaunchLogEntry | null {
  let furthest: LaunchLogEntry | null = null;
  for (const entry of track.log) {
    if (entry.phase === 'failed') continue;
    if (!furthest || (LAUNCH_PHASE_RANK[entry.phase] ?? 0) >= (LAUNCH_PHASE_RANK[furthest.phase] ?? 0)) furthest = entry;
  }
  return furthest;
}

/** Appends a progress line unless the log already holds it (status polls and events overlap, and clocks may skew). */
export function appendLaunchProgress(track: LaunchTrack, entry: LaunchLogEntry, update: Partial<Pick<LaunchTrack, 'sha' | 'status' | 'error'>> = {}): LaunchTrack {
  const seen = track.log.some((line) => line.phase === entry.phase && line.message === entry.message);
  return { ...track, ...update, log: seen ? track.log : [...track.log, entry] };
}

/** The build target a `build` / `upload` message names; the launcher's messages are `building tenant worker`, `uploading …/machine.js`, … */
export function launchMessageTarget(message: string): ReleaseTarget | null {
  if (/worker/i.test(message)) return 'worker';
  if (/machine/i.test(message)) return 'machine';
  if (/frontend/i.test(message)) return 'frontend';
  return null;
}

const LAUNCH_PHASE_LABEL: Record<string, string> = {
  queued: 'Preparing…',
  install: 'Installing…',
  upload: 'Uploading…',
  stage: 'Staging release…',
  launch: 'Launching…',
  launched: 'Launched',
  restart: 'Restarting this machine…',
  reload: 'Reloading…',
  failed: 'Launch failed',
};

/** Short human label for the pill: `Building machine…`, `Uploading…`. */
export function launchPhaseLabel(entry: LaunchLogEntry): string {
  if (entry.phase === 'build') {
    const target = launchMessageTarget(entry.message);
    return target ? `Building ${RELEASE_TARGET_LABEL[target].toLowerCase()}…` : 'Building…';
  }
  return LAUNCH_PHASE_LABEL[entry.phase] ?? `${entry.phase}…`;
}

/** Current fleet machines whose complete host generation matches the selection; a fleet with no machines has converged. */
export function machineConvergence(status: DeploymentStatusView): { applied: number; total: number } {
  const desired = status.desired.machine ?? status.defaultRelease;
  const machines = Object.values(status.current.machines);
  return { applied: machines.filter((machine) => machine.sha === desired).length, total: machines.length };
}

/** Label of the release the account's Worker runs, or `published default` for a Worker with no release record. */
export function runningLabel(status: DeploymentStatusView): string {
  const sha = status.current.worker.sha;
  if (sha === null) return 'published default';
  return status.releases.find((release) => release.sha === sha)?.label ?? shortSha(sha);
}
