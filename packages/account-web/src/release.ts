import type { DeploymentStatusView, LaunchProgressView, LaunchSourceView, ReleaseStatus, ReleaseTarget } from '@gitspace/protocol';

/** One release as the machine reports it; the wire shape, not the zod one. */
export type ReleaseRecordView = DeploymentStatusView['releases'][number];

export const RELEASE_TARGETS: readonly ReleaseTarget[] = ['worker', 'machine', 'frontend'];
export const RELEASE_TARGET_LABEL: Record<ReleaseTarget, string> = { worker: 'Worker', machine: 'Machine', frontend: 'Frontend' };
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

/** Newest release built from a workspace, or null when it never launched. */
export function workspaceRelease(status: DeploymentStatusView, workspaceId: string): ReleaseRecordView | null {
  let newest: ReleaseRecordView | null = null;
  for (const release of status.releases) {
    if (release.source?.kind !== 'workspace' || release.source.workspaceId !== workspaceId) continue;
    if (!newest || release.createdAt > newest.createdAt) newest = release;
  }
  return newest;
}

/** A release by its label, or its short sha when the account has no record of it. */
export function releaseLabel(status: DeploymentStatusView, sha: string): string {
  return status.releases.find((release) => release.sha === sha)?.label ?? shortSha(sha);
}

/** What a machine says while its update waits for work on it to end. */
export const UPDATE_WAITS = 'Updates when its work is done';

/** One machine's release as a person reads it: the release it runs, then its update to the release it is asked to
 * follow when it runs another (`Updating to …`, that it waits, or `Update to … failed: <reason>` as `warning`). A machine
 * with no update shows its admission instead: blocked with its reason, or updating. */
export function machineReleaseText(status: DeploymentStatusView | null, machineId: string): { text: string; tone: 'muted' | 'warning' } {
  const { running, state, to, reason, waitingSince } = machineUpdate(status, machineId);
  const on = running === null ? 'Release unknown' : `On ${running}`;
  if (state === 'failed') return { text: to === null ? `${on} · update failed${reason ? `: ${reason}` : ''}` : `${on} · Update to ${to} failed: ${reason ?? 'the machine reported no reason'}`, tone: 'warning' };
  if (waitingSince !== null) return { text: `${on} · ${UPDATE_WAITS}`, tone: 'muted' };
  if (state === 'updating') return { text: to === null ? `${on} · updating` : `${on} · Updating to ${to}…`, tone: 'muted' };
  return { text: on, tone: 'muted' };
}

/** The release a machine runs (`running`, null when unknown), whether it is another than machines are asked to run
 * (`outdated`), and its update: `to` null when the machine names no release, `reason` null when it gave none,
 * `waitingSince` null unless it waits for work on the machine to end. */
export interface MachineUpdate { running: string | null; outdated: boolean; state: 'failed' | 'updating' | null; to: string | null; reason: string | null; waitingSince: string | null }
export function machineUpdate(status: DeploymentStatusView | null, machineId: string): MachineUpdate {
  if (status === null) return { running: null, outdated: false, state: null, to: null, reason: null, waitingSince: null };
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
    waitingSince: state === 'updating' ? update?.waitingSince ?? null : null,
  };
}

/** Whether a machine is on its way to another release, so a page that shows machines reads the status again. */
export function machinesUpdating(status: DeploymentStatusView | null | undefined): boolean {
  return Object.values(status?.machineExecution ?? {}).some(({ update }) => update?.state === 'updating');
}

/** The release beside the person's name. `still`: what runs, or an update that waits for a computer; `moving`: one on its
 * way; `ready`: a newer page to load; `failed`: one that ended without. */
export interface ReleaseLine { text: string; tone: 'still' | 'moving' | 'ready' | 'failed' }

/** `ready`: a newer frontend than this page's is there. `online`: the computers that can follow a release now; one that is
 * off does so when it is back, and nobody waits for it. */
export function releaseLine(status: DeploymentStatusView, ready: boolean, online: readonly { id: string; label: string }[]): ReleaseLine {
  const name = (sha: string | null): string => sha === null ? 'the published release' : releaseLabel(status, sha).replace(/^v\d+\.\d+\.\d+-(?=rc\.)/u, '');
  const { launch } = status;
  if (launch?.status === 'running') {
    const built = launch.source.kind === 'release' ? null : latestLaunchProgress(launchTrackFrom(launch));
    return { tone: 'moving', text: built ? launchPhaseLabel(built) : `Updating to ${name(launch.sha ?? (launch.source.kind === 'release' ? launch.source.sha : null))}…` };
  }
  const wanted = (target: ReleaseTarget): string | null => status.desired[target] ?? status.defaultRelease;
  if (ready) return { tone: 'ready', text: `${name(wanted('frontend'))} is ready` };
  if (launch?.status === 'failed') return { tone: 'failed', text: 'Update failed' };
  const record = (target: ReleaseTarget): ReleaseRecordView | undefined => status.releases.find(({ sha }) => sha === wanted(target));
  const applying = record('worker')?.status.worker === 'pending' || record('frontend')?.status.frontend === 'pending'
    || (status.current.worker.sha !== wanted('worker') && record('worker') !== undefined && record('worker')?.status.worker !== 'failed');
  const computers = online.flatMap(({ id, label }) => {
    const running = status.current.machines[id];
    if (!running) return [];
    const update = machineUpdate(status, id), followed = running.sha === wanted('machine');
    return [{ label, followed, failed: !followed && (update.state === 'failed' || record('machine')?.status.machines[id] === 'failed'), waits: update.waitingSince !== null }];
  });
  const behind = computers.filter(({ followed, failed }) => !followed && !failed), failed = computers.filter((computer) => computer.failed);
  if (!applying && behind.length > 0 && behind.every(({ waits }) => waits)) {
    return { tone: 'still', text: behind.length === 1 ? `${behind[0]?.label} updates when its work is done` : `${behind.length} computers update when their work is done` };
  }
  if (applying || behind.length > 0) {
    return { tone: 'moving', text: `Updating to ${name(wanted(applying ? 'worker' : 'machine'))}…${behind.length ? ` ${computers.length - behind.length} of ${computers.length} computers` : ''}` };
  }
  if (failed.length > 0) return { tone: 'failed', text: failed.length === 1 ? `${failed[0]?.label} couldn’t update` : `${failed.length} computers couldn’t update` };
  return { tone: 'still', text: name(status.current.worker.sha) };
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
