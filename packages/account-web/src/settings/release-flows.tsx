// What Team › Releases launches, each in its dialog: a release the team has, or the GitSpace project's branch, which a
// machine builds first; to every part, or to those chosen. And ending a launch nobody finishes, and Back to default.
import type { DeploymentStatusView, ReleaseTarget } from '@gitspace/protocol';
import { Select, SelectContent, SelectItem, SelectTrigger, Switch } from '@gitspace/ui';
import { useState } from 'react';
import { launchTargets, releaseLabel, RELEASE_TARGET_LABEL, RELEASE_TARGETS, shortSha, type ReleaseRecordView } from '../release.js';
import type { RuntimeLaunch } from '../useRuntimeLaunch.js';
import { makeChange, type ChangeLine } from './page-parts.js';
import { ActionDialog, Callout, Hint, refusalOf, Summary } from './team-kit.js';

/** What each part of GitSpace is. */
export const PART_HELP: Readonly<Record<ReleaseTarget, string>> = {
  worker: 'The part in the cloud: the team’s address, agents’ conversations and settings.',
  frontend: 'The pages you see in the browser.',
  machine: 'The program on each computer and cloud machine that runs work.',
};
/** The parts in the order this page shows them. */
export const PARTS: readonly ReleaseTarget[] = ['worker', 'frontend', 'machine'];

/** The parts `release` was built for that the team's GitSpace takes from a launch. */
export function partsOf(release: ReleaseRecordView, status: DeploymentStatusView): ReleaseTarget[] {
  const taken = launchTargets(status);
  return PARTS.filter((part) => taken.includes(part) && (part === 'machine' ? release.artifacts.machine !== null || release.artifacts.portable !== undefined : release.artifacts[part] !== null));
}
/** The release `part` is asked to run. */
export function wanted(status: DeploymentStatusView, part: ReleaseTarget): string | null {
  return status.desired[part] ?? status.defaultRelease;
}
export const andList = (names: readonly string[]): string => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

export type ReleaseFlow =
  | { kind: 'release'; release: ReleaseRecordView; parts: readonly ReleaseTarget[] }
  | { kind: 'branch'; parts: readonly ReleaseTarget[] }
  | { kind: 'default' }
  | { kind: 'discard'; launchId: string };

interface FlowProps { status: DeploymentStatusView; launch: RuntimeLaunch; machines: ReadonlyArray<{ id: string; label: string }>; line: ChangeLine; onClose(): void; onLaunched(): void }
/** The open dialog. `machines`: the online ones that can build. `onLaunched`: a launch began. */
export function ReleaseDialog({ flow, ...props }: FlowProps & { flow: ReleaseFlow }) {
  const { status, launch, line, onClose, onLaunched } = props;
  switch (flow.kind) {
    case 'release': case 'branch': return <LaunchDialog flow={flow} {...props} />;
    case 'discard': return <ActionDialog id="discard-launch" title="Discard this launch?" label="Discard launch" close="Keep it going" onClose={onClose}
      act={() => makeChange(line, 'Discard the launch', async () => { await launch.discard(flow.launchId); onClose(); }, 'The launch is discarded.')}>
      <p className="text-body text-foreground">Do this when it has stopped for good: the machine that builds it is gone, or nothing moves any more. What has changed over already stays, and you can start another launch.</p>
    </ActionDialog>;
    case 'default': {
      const { defaultRelease } = status;
      if (defaultRelease === null) return null;
      const name = releaseLabel(status, defaultRelease);
      return <ActionDialog id="back-to-default" title={`Go back to ${name}?`} label="Go back" onClose={onClose} act={() => begin(launch, line, `Going back to ${name}.`, () => launch.backToDefault(), () => { onClose(); onLaunched(); })}>
        <Summary rows={PARTS.filter((part) => wanted(status, part) !== defaultRelease).map((part) => [RELEASE_TARGET_LABEL[part], `${releaseLabel(status, wanted(status, part) ?? '')} → ${name}`])} />
        <Hint>The worker changes over first. Machines and the frontend follow.</Hint>
      </ActionDialog>;
    }
  }
}

/** Starts a launch from a dialog, which keeps its refusal: the page then shows no failed launch of its own for it. */
async function begin(launch: RuntimeLaunch, line: ChangeLine, done: string, start: () => Promise<void>, started: () => void): Promise<string | null> {
  try { await start(); }
  catch (error) { launch.setOpen(false); return refusalOf(error, 'Launch it'); }
  started();
  line.said(done);
  return null;
}

function LaunchDialog({ flow, status, launch, machines, line, onClose, onLaunched }: FlowProps & { flow: Extract<ReleaseFlow, { kind: 'release' | 'branch' }> }) {
  const [parts, setParts] = useState<ReadonlySet<ReleaseTarget>>(new Set(flow.parts));
  const [machineId, setMachineId] = useState(machines[0]?.id ?? '');
  const head = status.canonical;
  if (flow.kind === 'branch' && head === null) return null;
  const release = flow.kind === 'release' ? flow.release : null;
  const name = release?.label ?? `${head?.branch ?? ''}, at ${shortSha(head?.commit ?? '')}`;
  const offered = release ? partsOf(release, status) : PARTS.filter((part) => launchTargets(status).includes(part));
  const chosen = offered.filter((part) => parts.has(part));
  const toDefault = release !== null && release.sha === status.defaultRelease;
  const everything = RELEASE_TARGETS.every((part) => chosen.includes(part));
  const effect = !chosen.length ? 'Choose at least one part.'
    : toDefault ? 'It is the default already. Parts and machines on something else come back to it.'
    : everything && release?.source?.kind !== 'workspace' && (release === null || release.source !== null) ? `${release ? name : 'It'} becomes the default: every part, and every new computer, follows it.`
    : `This is a trial.${status.defaultRelease === null ? '' : ` The default stays ${releaseLabel(status, status.defaultRelease)}${launchTargets(status).length > 1 ? ', and “Back to default” ends it' : ''}.`}`;
  const split = chosen.includes('worker') !== chosen.includes('frontend') && offered.includes('worker') && offered.includes('frontend');
  const start = () => release ? launch.launchRelease(release.sha, chosen) : head ? launch.start({ kind: 'canonical', repository: head.repository, branch: head.branch, commit: head.commit }, machineId, chosen) : Promise.reject(new Error('Check the branch first.'));
  return <ActionDialog id="launch-release" title={`Launch ${name}?`} label="Launch" ready={chosen.length > 0 && (release !== null || machineId !== '')} onClose={onClose}
    act={() => begin(launch, line, `${release ? name : head?.branch ?? 'The branch'} is launching.`, start, () => { onClose(); onLaunched(); })}>
    {release ? <Hint>It is built already.</Hint> : machines.length ? <div className="flex flex-col gap-1.5"><span className="text-body font-medium text-foreground">Which machine builds it?</span>
      <Select value={machineId} onValueChange={(value) => setMachineId(value ?? '')}><SelectTrigger aria-label="Which machine builds it?" className="w-full" /><SelectContent>{machines.map((machine, index) => <SelectItem key={machine.id} value={machine.id} index={index}>{machine.label}</SelectItem>)}</SelectContent></Select>
      <Hint>It fetches this commit into a clean folder. No workspace is touched.</Hint>
    </div> : <Callout warn title="No machine is online to build it." />}
    <div role="group" aria-label="Which parts?" className="flex flex-col gap-1.5"><span className="text-body font-medium text-foreground">Which parts?</span>
      {offered.map((part) => <div key={part} className="flex flex-col"><Switch label={RELEASE_TARGET_LABEL[part]} checked={parts.has(part)} onToggle={() => setParts((now) => { const next = new Set(now); if (!next.delete(part)) next.add(part); return next; })} /><Hint>{PART_HELP[part]}</Hint></div>)}
    </div>
    <div data-launch-effect=""><Callout title={effect}>{split ? <span className="text-caption">The Worker and the Frontend are made for each other. Launch one alone only when the other didn’t change: a page from another release can fail against this Worker.</span> : null}</Callout></div>
    {chosen.includes('machine') ? <Hint>Each machine restarts GitSpace to change over.</Hint> : null}
  </ActionDialog>;
}
