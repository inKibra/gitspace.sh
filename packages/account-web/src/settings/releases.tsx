// Team › Releases: the release of GitSpace the team runs. What runs now, by part, with the machines that are behind and why;
// the GitSpace project's branch, which can be built and launched; and every release the team has, each of which can be
// launched again, whole or in parts, unless the team's storage has moved past it. A launch shows its steps on top. Only
// Owners launch (`account.source`). An install that upgrades by its deploy launches to machines only, and has no Back to
// default.
import { INSTALL_UPGRADES_SENTENCE, type DeploymentStatusView, type ReleaseTarget } from '@gitspace/protocol';
import { whyAccount } from '@gitspace/protocol/teams';
import { Button } from '@gitspace/ui';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { launchSteps } from '../LaunchSheet.js';
import { installManaged, machineUpdate, releaseLabel, RELEASE_STATUS_LABEL, RELEASE_TARGET_LABEL, RELEASE_TARGETS, shortSha, UPDATE_WAITS, type LaunchTrack, type ReleaseRecordView } from '../release.js';
import { rpcClient } from '../rpc-client.js';
import { useAccountDirectorySnapshot } from '../SynchronizationProvider.js';
import { useRuntimeLaunch } from '../useRuntimeLaunch.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { ItemList, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { dateText, makeChange, valueOf } from './page-parts.js';
import type { SettingsMachineView, SettingsPageProps } from './props.js';
import { andList, PART_HELP, partsOf, PARTS, ReleaseDialog, wanted, type ReleaseFlow } from './release-flows.js';
import { Act, Callout, Hint, Note, Pill, refusalOf, Row, Rows, Section, Summary } from './team-kit.js';

/** How many releases show before the rest fold. */
const RELEASES_SHOWN = 8;

interface ReleaseItem extends ListItem { release: ReleaseRecordView; runs: readonly ReleaseTarget[] }

function timeText(at: string): string {
  return new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
/** Why a machine isn't on the release machines are asked to run, or null when it is. */
function behind(status: DeploymentStatusView, machine: SettingsMachineView): { text: string; tone: 'blue' | 'orange' | null } | null {
  const update = machineUpdate(status, machine.id);
  if (update.state === 'failed') return { text: `${update.to === null ? 'Its update' : `Update to ${update.to}`} failed: ${update.reason ?? 'the machine gave no reason'}`, tone: 'orange' };
  if (!update.outdated && update.state === null && update.running !== null) return null;
  if (machine.state === 'online' && update.waitingSince !== null) return { text: UPDATE_WAITS, tone: 'blue' };
  if (machine.state === 'online') return update.state === 'updating' ? { text: `Updating to ${update.to ?? 'the release machines run'}…`, tone: 'blue' } : { text: update.running === null ? 'It hasn’t said which release it runs' : 'Waiting to update', tone: null };
  return { text: machine.kind === 'sandbox' && machine.desiredState === 'offline' ? 'Stopped. It updates when it starts' : 'Offline. It updates when it is back', tone: null };
}

export function ReleasesPage({ heading, deployment, onRefreshDeployment, machines, machineViewer }: Pick<SettingsPageProps, 'deployment' | 'onRefreshDeployment' | 'machines' | 'machineViewer'> & { heading: SettingsHeading }) {
  const launch = useRuntimeLaunch(deployment, onRefreshDeployment);
  const directory = useAccountDirectorySnapshot().value;
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const [flow, setFlow] = useState<ReleaseFlow | null>(null);
  const [allMachines, setAllMachines] = useState(false);
  const [allReleases, setAllReleases] = useState(false);
  const [checking, setChecking] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (deployment === null) return <SettingsCanvas {...heading}><EmptyState title="Asking the team what it runs…" /></SettingsCanvas>;
  const refusal = machineViewer === null ? null : whyAccount(machineViewer.accountRole, 'account.source');
  const install = installManaged(deployment);
  const { defaultRelease, canonical: head, desired } = deployment;
  const busy = deployment.launch?.status === 'running';
  const waits = refusal ?? (busy ? 'Another launch is running' : null);
  const name = (sha: string | null) => sha === null ? 'No release yet' : releaseLabel(deployment, sha);
  const releaseOf = (sha: string | null) => deployment.releases.find((release) => release.sha === sha) ?? null;
  const isTrial = (part: ReleaseTarget) => desired[part] !== null && desired[part] !== defaultRelease;
  const onDefault = !RELEASE_TARGETS.some(isTrial);
  const workspaceName = (id: string) => directory?.workspaces.find((workspace) => workspace.id === id)?.name ?? id;
  const sourceText = ({ source }: ReleaseRecordView) => source === null ? 'It isn’t recorded where it came from'
    : source.kind === 'release' ? 'Published by GitSpace' : source.kind === 'canonical' ? `Built from ${source.branch ?? 'the GitSpace project'}`
    : `Built from the workspace ${workspaceName(source.workspaceId)}${source.uncommittedFiles ? `, with ${source.uncommittedFiles} ${source.uncommittedFiles === 1 ? 'file' : 'files'} not committed` : ''}`;

  const late = machines.flatMap((machine) => { const why = behind(deployment, machine); return why === null ? [] : [{ machine, why }]; });
  const broken = machines.filter((machine) => machineUpdate(deployment, machine.id).state === 'failed');
  const machineRelease = releaseOf(wanted(deployment, 'machine'));
  const items = [...deployment.releases].sort((left, right) => right.createdAt.localeCompare(left.createdAt)).map((release): ReleaseItem => ({
    id: release.sha, name: release.label, detail: sourceText(release), release, runs: PARTS.filter((part) => wanted(deployment, part) === release.sha),
  }));
  const failedOnce = ({ release }: ReleaseItem) => release.error !== null || release.status.worker === 'failed' || Object.values(release.status.machines).includes('failed');
  const statusOf = (item: ReleaseItem): { text: string; tone: 'red' | 'dim' | null } => item.runs.length ? { text: `Runs: ${andList(item.runs.map((part) => RELEASE_TARGET_LABEL[part]))}`, tone: null }
    : item.release.refusal ? { text: 'Can’t be launched any more', tone: 'dim' } : failedOnce(item) ? { text: 'Failed', tone: 'red' } : { text: 'Not in use', tone: null };
  const columns: ListColumn<ReleaseItem>[] = [
    { id: 'status', label: 'Status', width: 230, stays: true, cell: (item) => { const { text, tone } = statusOf(item); return <span className="inline-flex items-center gap-1.5">{tone === null ? null : <StatusDot color={tone} />}{text}</span>; }, by: (item) => statusOf(item).text },
    { id: 'built', label: 'Built', width: 130, cell: ({ release }) => dateText(release.createdAt), by: ({ release }) => -new Date(release.createdAt).getTime() },
  ];
  const at = items.find(({ id }) => id === openId);

  // The branch's head already runs when every part that runs a commit of the project runs this one.
  const runsHead = head !== null && PARTS.every((part) => { const source = releaseOf(wanted(deployment, part))?.source; return source?.kind === 'canonical' && source.commit === head.commit; });
  const check = async () => {
    setChecking(true);
    await makeChange({ said, failed }, 'Check the branch', async () => { await valueOf(rpcClient.deployment.checkCanonical({})); await onRefreshDeployment(); }, 'The branch is checked.');
    setChecking(false);
  };
  // A launch shows while it runs and as it ends; one that failed before the page opened, until something else launches.
  const latest = deployment.launch;
  const failedLately = latest !== null && latest.status === 'failed' && latest.updatedAt >= desired.updatedAt && dismissed !== latest.launchId;
  const shown = launch.launch !== null && (launch.open || (failedLately && launch.launch.launchId === latest.launchId)) ? launch.launch : null;
  const again = shown?.status !== 'failed' ? null : shown.source.kind === 'canonical' ? { kind: 'branch' as const, parts: shown.targets }
    : shown.source.kind === 'release' ? ((release) => release && !release.refusal ? { kind: 'release' as const, release, parts: shown.targets } : null)(releaseOf(shown.source.sha)) : null;
  const running = (part: 'worker' | 'frontend') => {
    // The Worker says itself what it runs; another than it is asked to run is a launch that didn't take.
    const own = part === 'worker' ? deployment.current.worker.sha : null;
    const asked = wanted(deployment, part);
    // What the platform last recorded doesn't prove which Worker answered; a difference is worth seeing.
    const { platformWorker, worker } = deployment.current;
    const notes = [PART_HELP[part], own !== null && asked !== null && own !== asked ? `It was asked to run ${name(asked)}, and still runs this one.` : null,
      part === 'worker' && platformWorker && platformWorker.version !== worker.version ? `The platform last recorded another: ${platformWorker.sha === null ? platformWorker.version ?? 'none' : name(platformWorker.sha)}.` : null];
    return <Row title={<span className="flex flex-wrap items-center gap-2" data-running={part}>{RELEASE_TARGET_LABEL[part]}{isTrial(part) ? <Pill tone="blue">Trial</Pill> : null}</span>} description={notes.filter(Boolean).join(' ')}>
      <span className="text-caption text-foreground">{name(own ?? asked)}</span>
    </Row>;
  };
  const listed = allMachines ? [...late, ...machines.filter((machine) => !late.some((entry) => entry.machine.id === machine.id)).map((machine) => ({ machine, why: null }))] : late;
  const caught = machines.length - late.length;
  const releases = allReleases ? items : items.slice(0, RELEASES_SHOWN);
  return <SettingsCanvas {...heading} line={line}
    actions={install || onDefault || defaultRelease === null ? undefined : <Act reason={waits ?? (releaseOf(defaultRelease)?.refusal ? `${name(defaultRelease)} can’t be launched any more` : null)} variant="secondary" onClick={() => setFlow({ kind: 'default' })}>Back to default…</Act>}
    panel={at ? <ReleasePanel item={at} status={deployment} machines={machines} source={sourceText(at.release)} refusal={waits} line={line} onLaunch={(parts) => setFlow({ kind: 'release', release: at.release, parts })} onClose={close} /> : null}>
    <div className="flex flex-col gap-8">
      {shown ? <LaunchProgress launch={shown} name={shown.source.kind === 'release' ? name(shown.source.sha) : shown.source.kind === 'canonical' ? `${shown.source.branch}, at ${shortSha(shown.source.commit)}` : `From the workspace ${workspaceName(shown.source.workspaceId)}`} refusal={refusal}
        onDiscard={() => setFlow({ kind: 'discard', launchId: shown.launchId })} onAgain={again && (() => setFlow(again))} onDismiss={() => { launch.setOpen(false); setDismissed(shown.launchId); }} /> : null}
      {broken.length ? <div data-failed-machines=""><Callout warn title={`${andList(broken.map(({ label }) => label))} couldn’t update.`} actions={machineRelease && !machineRelease.refusal ? <Act reason={waits} variant="tertiary" size="compact" onClick={() => setFlow({ kind: 'release', release: machineRelease, parts: ['machine'] })}>Launch {machineRelease.label} to machines…</Act> : undefined}>
        <span>{broken.length === 1 ? `${machineUpdate(deployment, broken[0]?.id ?? '').reason ? `It said: ${machineUpdate(deployment, broken[0]?.id ?? '').reason}` : 'It gave no reason'}. It keeps` : 'They keep'} running the older release. A failed machine doesn’t try again by itself: fix it, then launch {name(wanted(deployment, 'machine'))} to machines again.</span>
      </Callout></div> : null}
      <Section title="Running now" description={defaultRelease === null ? 'There is no default release yet. Launching the branch or a published release to every part makes one.'
        : install ? <>This install was last deployed with <strong className="font-medium text-foreground">{name(defaultRelease)}</strong>. A machine launch is a trial in front of it.</>
        : <>The default is <strong className="font-medium text-foreground">{name(defaultRelease)}</strong>: every part, and every new computer, follows it. A part on another release is a trial. Changed {timeText(desired.updatedAt)}.</>}>
        <Rows label="Running now">
          {running('worker')}
          {running('frontend')}
          <Row title={<span className="flex flex-wrap items-center gap-2" data-running="machine">{RELEASE_TARGET_LABEL.machine}{isTrial('machine') ? <Pill tone="blue">Trial</Pill> : null}</span>}
            description={<>{PART_HELP.machine} {machines.length ? <strong className="font-medium text-foreground">{caught} of {machines.length} {machines.length === 1 ? 'machine' : 'machines'} {caught === 1 ? 'is' : 'are'} on it.</strong> : 'No machine yet.'}</>}
            extra={<div className="mt-2 flex flex-col gap-2">
              {listed.length ? <ul className="flex flex-col divide-y divide-border text-caption">{listed.map(({ machine, why }) => <li key={machine.id} data-release-machine={machine.id} className="flex items-baseline justify-between gap-x-3 py-2">
                <span className="flex min-w-0 flex-col gap-0.5"><span className="text-foreground">{machine.label}</span>{why ? <span className="text-muted-foreground">{why.tone === null ? null : <span className="mr-1.5 inline-block align-middle"><StatusDot color={why.tone} /></span>}{why.text}</span> : null}</span>
                <span className="shrink-0 text-muted-foreground">{machineUpdate(deployment, machine.id).running ?? 'Unknown'}</span>
              </li>)}</ul> : null}
              {caught ? <div><Button variant="ghost" size="compact" className="-ml-2" aria-expanded={allMachines} onClick={() => setAllMachines((now) => !now)}>{allMachines ? late.length ? 'Show only those behind' : 'Hide machines' : `Show all ${machines.length} ${machines.length === 1 ? 'machine' : 'machines'}`}</Button></div> : null}
            </div>}>
            <span className="text-caption text-foreground">{name(wanted(deployment, 'machine'))}</span>
          </Row>
        </Rows>
      </Section>
      <Section title="The GitSpace project’s branch" description="The team has a copy of GitSpace’s own code, as a project. To try a change to it, choose “Launch GitSpace from here” in that workspace’s menu.">
        <Rows label="The GitSpace project’s branch"><Row title={head ? `${head.branch} · ${head.repository.replace(/^https:\/\/github\.com\//u, '').replace(/\.git$/u, '')}` : 'Its branch'}
          description={head ? <>At <span className="font-mono">{shortSha(head.commit)}</span>, checked {timeText(head.checkedAt)}. {runsHead ? 'You run it.' : 'The branch moving is not a release: launching it builds one, on a machine.'}</> : 'Not checked yet.'}>
          <Button variant="tertiary" size="compact" aria-label="Check the branch now" loading={checking} disabled={checking} onClick={() => void check()}>Check</Button>
          {head && !runsHead ? <Act reason={waits} variant="secondary" size="compact" onClick={() => setFlow({ kind: 'branch', parts: PARTS })}>Launch {head.branch}…</Act> : null}
        </Row></Rows>
      </Section>
      <Section title={`All releases · ${items.length}`}>
        {items.length ? <ItemList label="Releases" nameLabel="Release" columns={columns} groups={[{ title: null, items: releases }]} openId={openId} onOpen={open} /> : <EmptyState title="No releases yet." description={install ? 'Each deploy of this install records the release it runs here.' : 'Launch the branch above, or a workspace of the GitSpace project, to build one.'} />}
        {items.length > RELEASES_SHOWN ? <div><Button variant="ghost" size="compact" aria-expanded={allReleases} onClick={() => setAllReleases((now) => !now)}>{allReleases ? 'Show fewer' : `Show all ${items.length}`}</Button></div> : null}
      </Section>
      {install ? <Note>{INSTALL_UPGRADES_SENTENCE} It launches to machines only, and has no Back to default.</Note> : null}
    </div>
    {flow ? <ReleaseDialog key={flow.kind} flow={flow} status={deployment} launch={launch} line={{ said, failed }} onClose={() => setFlow(null)}
      machines={machines.filter((machine) => machine.state === 'online' && (machine.owner === undefined || machine.owner === machineViewer?.principalId)).map(({ id, label }) => ({ id, label }))} /> : null}
  </SettingsCanvas>;
}

/** A launch's steps. `onAgain`: null where it can't be tried again from here. */
function LaunchProgress({ launch, name, refusal, onDiscard, onAgain, onDismiss }: { launch: LaunchTrack; name: string; refusal: string | null; onDiscard(): void; onAgain: (() => void) | null; onDismiss(): void }) {
  // One the team already has isn't built: its first three steps never happen.
  const steps = launchSteps(launch).slice(launch.source.kind === 'release' ? 3 : 0);
  const parts = andList(PARTS.filter((part) => launch.targets.includes(part)).map((part) => RELEASE_TARGET_LABEL[part]));
  const done = launch.status === 'succeeded' && steps.every(({ state }) => state === 'done');
  const built = launch.source.kind !== 'release';
  // It is above the list it was started from.
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => { top.current?.scrollIntoView({ block: 'nearest' }); }, [launch.launchId]);
  return <div ref={top}><Section title={launch.status === 'failed' ? 'Launch failed' : done ? 'GitSpace launched' : 'Launching GitSpace'} description={launch.status === 'running' ? `You can leave this page.${built ? ' If the machine that builds it is gone for good, discard the launch.' : ''}` : undefined}>
    <Rows label="Launch"><Row title={name} description={parts} extra={<>
      <ol aria-label="Launch steps" className="mt-2 flex flex-col gap-1.5 text-caption">{steps.map((step) => <li key={step.id} data-state={step.state} className="flex flex-wrap items-center gap-2">
        <StatusDot color={step.state === 'done' ? 'green' : step.state === 'active' ? 'blue' : step.state === 'failed' ? 'red' : 'dim'} pulse={step.state === 'active'} />
        <span className={step.state === 'pending' ? 'text-muted-foreground' : 'text-foreground'}>{step.label}</span>
        {step.state === 'active' && step.sub.length ? <span className="text-muted-foreground">{step.sub.filter(({ state }) => state === 'active').map(({ label }) => label).join(', ')}</span> : null}
        {step.state === 'active' && launch.status === 'succeeded' ? <span className="text-muted-foreground">{step.detail}</span> : null}
      </li>)}</ol>
      {launch.status === 'failed' ? <p role="alert" className="mt-2 text-caption text-destructive">{launch.error ?? 'The launch did not finish.'}</p> : null}
      {launch.status === 'failed' && launch.source.kind === 'workspace' ? <Hint>Launch it again from that workspace’s menu.</Hint> : null}
    </>}>
      {launch.status === 'running' ? <Act reason={refusal} variant="tertiary" size="compact" onClick={onDiscard}>Discard launch…</Act> : <>
        {onAgain ? <Act reason={refusal} variant="secondary" size="compact" onClick={onAgain}>Try again…</Act> : null}
        <Button variant="tertiary" size="compact" onClick={onDismiss}>Close</Button>
      </>}
    </Row></Rows>
  </Section></div>;
}

/** One release: where it went, where it came from, and launching it again. `refusal`: why nothing can be launched now. */
function ReleasePanel({ item, status, machines, source, refusal, line, onLaunch, onClose }: { item: ReleaseItem; status: DeploymentStatusView; machines: readonly SettingsMachineView[]; source: string; refusal: string | null; line: ReactNode; onLaunch(parts: readonly ReleaseTarget[]): void; onClose(): void }) {
  const { release, runs } = item;
  const parts = partsOf(release, status);
  const elsewhere = parts.some((part) => !runs.includes(part));
  const failures = Object.entries(release.machineErrors ?? {});
  const outcomes = Object.values(release.status.machines);
  const went = (part: ReleaseTarget): string => {
    const built = part === 'machine' ? release.artifacts.machine !== null || release.artifacts.portable !== undefined : release.artifacts[part] !== null;
    if (!built) return 'Not built for it';
    const outcome = part !== 'machine' ? RELEASE_STATUS_LABEL[release.status[part]] : outcomes.length === 0 ? 'not launched' : outcomes.includes('failed') ? 'failed on some' : outcomes.every((state) => state === 'applied') ? 'applied' : 'under way';
    return `${outcome.charAt(0).toUpperCase()}${outcome.slice(1)}${runs.includes(part) ? ', and running now' : ''}`;
  };
  const retry = !elsewhere && failures.length > 0 && parts.includes('machine') && runs.includes('machine');
  return <SidePanel id={item.id} title={item.name} badge={release.sha === status.defaultRelease ? <Pill tone="blue">Default</Pill> : runs.length ? <Pill tone="blue">Trial</Pill> : undefined} detail={`Built ${timeText(release.createdAt)}`} line={line} onClose={onClose}
    footer={release.refusal || !(elsewhere || retry) ? undefined : <Act reason={refusal} variant="secondary" size="compact" onClick={() => onLaunch(retry ? ['machine'] : parts)}>Launch {release.label}{retry ? ' to machines' : ''}…</Act>}>
    {release.refusal ? <div data-release-refusal=""><Callout title="It can’t be launched any more."><span>{release.refusal}</span></Callout></div> : null}
    {release.error ? <Callout warn title="It didn’t launch."><span>{release.error}</span></Callout> : null}
    <PanelSection title="Where it went"><Summary rows={PARTS.map((part) => [RELEASE_TARGET_LABEL[part], went(part)])} /></PanelSection>
    {failures.length ? <PanelSection title="Failed on"><ul className="flex flex-col gap-1.5">{failures.map(([machineId, reason]) => <li key={machineId} className="flex flex-col"><span>{machines.find(({ id }) => id === machineId)?.label ?? machineId}</span><Hint>{reason}</Hint></li>)}</ul></PanelSection> : null}
    <PanelSection title="Where it came from"><Summary rows={[['Source', source], ['Code', <span key="code" className="font-mono text-caption">{shortSha(release.source === null || release.source.kind === 'release' ? release.sha : release.source.commit)}</span>]]} /></PanelSection>
    {release.startupWarning ? <Callout title="It starts slowly."><span>{release.startupWarning}.</span></Callout> : null}
    {!release.refusal && elsewhere && runs.length === 0 ? <PanelSection title="Go back to it"><Hint>Launch it to every part, or to one. It is built already, so this is quick.</Hint></PanelSection> : null}
  </SidePanel>;
}
