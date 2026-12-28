import { useEffect, useRef, useState } from 'react';
import { INSTALL_UPGRADES_SENTENCE, type DeploymentStatusView, type LaunchProgressView, type LaunchSourceView, type ReleaseTarget } from '@gitspace/protocol';
import { appendLaunchProgress, installManaged, launchTrackFrom, RELEASE_TARGETS, shortSha, type LaunchTrack } from './release.js';
import { LAUNCHED_STORAGE_KEY, readLaunchedMark, type LaunchedMark } from './LaunchSheet.js';
import { usePaneActive } from './pane.js';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';

const reloadFrontend = () => window.location.reload();
export interface RuntimeLaunch {
  launch: LaunchTrack | null;
  /** Whether this page started it. One started elsewhere is only shown: the page is in use, and the line beside the
   * person's name offers the newer one. */
  own: boolean;
  open: boolean;
  setOpen(open: boolean): void;
  mark: LaunchedMark | null;
  dismiss(): void;
  /** Launches `targets` from `source`; a direct install launches to machines only, and refuses a Worker or frontend
   * target without asking the account. */
  start(source: LaunchSourceView, machineId: string, targets: readonly ReleaseTarget[]): Promise<void>;
  /** Every target returns to the default release; the account applies it, and this page follows it as a launch. A
   * direct install has none, and it is refused without asking the account. */
  backToDefault(): Promise<void>;
  /** Launches a release the account already holds to `targets`; the account applies it, and this page follows it. A
   * direct install takes machines only, and refuses the rest without asking the account. */
  launchRelease(sha: string, targets: readonly ReleaseTarget[]): Promise<void>;
  /** Stop following a running launch whose building machine is gone; a later report from that machine still wins. */
  discard(launchId: string): Promise<void>;
}

/** Follow accepted launch progress through the machine swap; never infer build success from a disconnect. A hidden pane
 * neither asks for progress nor reloads the page; it goes on once it shows. */
export function useRuntimeLaunch(status: DeploymentStatusView | null | undefined, refresh: () => unknown, reload = reloadFrontend): RuntimeLaunch {
  const [launch, setLaunch] = useState<LaunchTrack | null>(null);
  const [ownId, setOwnId] = useState<string | null>(null);
  const own = launch !== null && launch.launchId === ownId;
  const [open, setOpen] = useState(false);
  const [mark, setMark] = useState(() => readLaunchedMark(window.sessionStorage, Date.now()));
  const followed = useRef<string | null>(null);
  const reloaded = useRef<string | null>(null);
  const operation = useRef(0);
  const localAttempt = useRef(false);
  useEffect(() => () => { operation.current++; }, []);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const active = usePaneActive();
  const accept = (progress: LaunchProgressView) => {
    setLaunch(previous => previous?.launchId === progress.launchId
      ? appendLaunchProgress(previous, { phase: progress.phase, message: progress.message, at: progress.updatedAt }, { sha: progress.sha, status: progress.status, error: progress.error })
      : launchTrackFrom(progress));
  };
  useEffect(() => {
    const progress = status?.launch;
    if (localAttempt.current && progress?.launchId !== followed.current) return;
    if (!progress) return;
    if (progress.status === 'running' && followed.current !== progress.launchId) {
      followed.current = progress.launchId;
      setOpen(true);
    }
    accept(progress);
  }, [status?.launch]);
  useEffect(() => {
    if (!active || !launch || launch.status === 'failed' || followed.current !== launch.launchId || reloaded.current === launch.launchId) return;
    const timer = setInterval(() => { void refreshRef.current(); }, 1500);
    return () => clearInterval(timer);
  }, [active, launch?.launchId, launch?.status, launch?.log.at(-1)?.phase]);
  useEffect(() => {
    if (!active || !status || !launch?.sha || launch.status !== 'succeeded' || followed.current !== launch.launchId || reloaded.current === launch.launchId) return;
    const at = new Date().toISOString();
    if (launch.targets.includes('machine') && Object.entries(status.current.machines).some(([machineId, machine]) => machine.sha !== launch.sha && status.releases.find(release => release.sha === launch.sha)?.status.machines[machineId] !== 'failed')) {
      const held = Object.values(status.machineExecution ?? {}).some(({ update }) => update?.sha === launch.sha && update.waitingSince !== undefined);
      const message = held ? 'A busy machine updates when its work is done' : 'Waiting for the machines to restart';
      setLaunch(previous => !previous || previous.log.some(entry => entry.phase === 'restart' && entry.message === message) ? previous
        : { ...previous, log: [...previous.log.filter(entry => entry.phase !== 'restart'), { phase: 'restart', message, at }] });
      return;
    }
    if (launch.targets.includes('frontend') && (status.desired.frontend !== launch.sha || status.releases.find(release => release.sha === launch.sha)?.status.frontend !== 'applied')) return;
    if (launch.targets.includes('worker') && status.current.worker.sha !== launch.sha) return;
    reloaded.current = launch.launchId;
    setLaunch(previous => previous && appendLaunchProgress(previous, { phase: 'reload', message: own ? 'Reloading the launched frontend' : 'Launched', at }));
    if (!own) return;
    const nextMark = { sha: launch.sha, label: status.releases.find(release => release.sha === launch.sha)?.label ?? shortSha(launch.sha), at: Date.now() };
    window.sessionStorage.setItem(LAUNCHED_STORAGE_KEY, JSON.stringify(nextMark));
    reload();
  }, [active, status, launch, own, reload]);
  /** Starts a launch with `request` and follows the progress it answers; a refusal shows as a failed launch. */
  const run = async (source: LaunchSourceView, targets: readonly ReleaseTarget[], action: string, request: () => Promise<LaunchProgressView>) => {
    const token = ++operation.current;
    localAttempt.current = true;
    followed.current = null;
    setOpen(true);
    try {
      const progress = await request();
      if (operation.current !== token) return;
      followed.current = progress.launchId;
      setOwnId(progress.launchId);
      accept(progress);
    } catch (error) {
      if (operation.current === token) {
        const message = rpcErrorMessage(error, action);
        setOwnId(`rejected:${token}`);
        setLaunch({ launchId: `rejected:${token}`, source, targets: [...targets], sha: null, status: 'failed', error: message, log: [{ phase: 'failed', message, at: new Date().toISOString() }] });
      }
      throw error;
    }
    await refreshRef.current();
  };
  const start = (source: LaunchSourceView, machineId: string, targets: readonly ReleaseTarget[]) => run(source, targets, 'Launch workspace', async () => {
    if (!machineId.trim()) throw new Error('Attach and choose a machine to launch GitSpace.');
    if (installManaged(status) && targets.some(target => target !== 'machine')) throw new Error(INSTALL_UPGRADES_SENTENCE);
    const result = await rpcClient.deployment.launch({ source, machineId, targets: [...targets] });
    if (result.status === 'error') throw result.error;
    return result.value;
  });
  const backToDefault = () => run({ kind: 'release', sha: status?.defaultRelease ?? 'default' }, RELEASE_TARGETS, 'Back to default', async () => {
    if (installManaged(status)) throw new Error(INSTALL_UPGRADES_SENTENCE);
    const result = await rpcClient.deployment.backToDefault({});
    if (result.status === 'error') throw result.error;
    if (!result.value.launch) throw new Error('GitSpace did not start Back to default.');
    return result.value.launch;
  });
  const launchRelease = (sha: string, targets: readonly ReleaseTarget[]) => run({ kind: 'release', sha }, targets, 'Launch the release', async () => {
    if (installManaged(status) && targets.some(target => target !== 'machine')) throw new Error(INSTALL_UPGRADES_SENTENCE);
    const result = await rpcClient.deployment.launchRelease({ sha, targets: [...targets] });
    if (result.status === 'error') throw result.error;
    if (!result.value.launch) throw new Error('GitSpace did not start the launch.');
    return result.value.launch;
  });
  const discard = async (launchId: string) => {
    const result = await rpcClient.deployment.discardLaunch({ launchId });
    if (result.status === 'error') throw result.error;
    await refreshRef.current();
  };
  const dismiss = () => { window.sessionStorage.removeItem(LAUNCHED_STORAGE_KEY); setMark(null); };
  return { launch, own, open, setOpen, mark, dismiss, start, backToDefault, launchRelease, discard };
}
