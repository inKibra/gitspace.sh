// Settings › Machines. You › Machines lists the viewer's own computers, and for a Member the team's too, which they can
// only look at; Team › Machines, for Owners and Admins, lists every machine, with whose it is. A machine's panel says what
// runs on it, how loaded it is and who can use it, and changes it (`machine-flows.tsx`). It also holds the viewer's
// default machine, where their new work starts.
import type { UserSettings } from '@gitspace/protocol';
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';
import { cloudImageOperationActive, cloudImageOperationCancellable, type CloudImageState } from '@gitspace/protocol/cloud-image';
import { commandSandboxDetail, commandSandboxLabel, commandSandboxWarns, containersDetail, homeCopiesDetail, reportedCommandSandbox, reportedContainers, reportedHomeCopies, reportedOutside, UPDATE_HOLD_LIMIT_MS } from '@gitspace/protocol/deployment';
import { whyAccount } from '@gitspace/protocol/teams';
import { NO_LOGINS_FEATURE } from '@gitspace/protocol/machine-logins';
import { Button, DropdownContent, DropdownMenu, DropdownTrigger, MenuItem, Select, SelectContent, SelectItem, SelectTrigger, Switch } from '@gitspace/ui';
import { ChevronDown, Plus } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { machineRuns } from '../machine-runs.js';
import { EarlierPrograms, ResourceGauge } from '../MachinesPage.js';
import { OutOfStepNotice } from '../OutOfStep.js';
import { machineUpdate, UPDATE_WAITS, type MachineUpdate } from '../release.js';
import { navigateProductUrl, SETTINGS_ITEM_PARAM, settingsForUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { useVisibleInterval } from '../RuntimeBrowserTab.js';
import type { SettingsMachineView, SettingsPageProps } from './props.js';
import { useAccountDirectorySnapshot } from '../SynchronizationProvider.js';
import { SettingsCanvas, Term, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, ListTabs, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { machineKind, SANDBOX_SETTING, shortImage, useMachineFlows, type MachineCalls, type MachineFlows, type NamedRun } from './machine-flows.js';
import { BARE_LOGINS, MachineLogins, runsBare, useCommandSettings } from './machine-logins.js';
import { ProfilesOnMachine } from './machine-profile-decisions.js';
import { useNeedAction } from './needs.js';
import { ScopeBadge } from './scope.js';
import { Callout, FlowError, Hint, Note, refusalOf, Row, Rows, Summary } from './team-kit.js';

/** How new work picks its machine, in the order the cloud decides (`placementOrder`). `chosen`: the default machine, in
 * the words of the page that sets it. */
export function placement(chosen: string): string {
  return `New work starts on an online machine that is set up for the project. If several are, or none is, it takes ${chosen}, then the one with the fewest workspaces.`;
}
/** The team's page leaves out a person's own choice. */
const TEAM_PLACEMENT = 'New work goes to a machine set up for the project, then to the one with the fewest workspaces.';

/** `tone` null: nothing to notice, so no dot. */
interface Status { text: string; tone: 'blue' | 'orange' | 'red' | 'dim' | null }
/** `whose`: in words, for sorting, the filter and the panel; `badge`: as other lists show it. */
interface MachineItem extends ListItem { machine: SettingsMachineView; runs: readonly NamedRun[]; status: readonly Status[]; update: MachineUpdate; image: CloudImageState | undefined; features: readonly string[]; whose: string; badge: ReactNode }
type Scope = 'all' | 'yours' | 'team' | 'people';
const SCOPE_LABEL: Readonly<Record<Scope, string>> = { all: 'All', yours: 'Yours', team: 'Team', people: 'People’s' };
const NOTHING_IN: Readonly<Record<Scope, string>> = { all: 'No machine here.', yours: 'No computer of your own.', team: 'The team has no machine yet.', people: 'Nobody has a computer of their own here.' };

/** What a machine is doing, in words: a change of its image, else its state, with an update that runs or failed.
 * `manages`: what is wrong with it is the viewer's to fix. */
export function machineStatus(machine: SettingsMachineView, image: CloudImageState | undefined, update: MachineUpdate, manages: boolean): Status[] {
  const wrong = manages ? 'orange' : 'dim';
  if (cloudImageOperationActive(image)) return [image?.operation?.error ? { text: 'Blocked', tone: wrong } : { text: 'Changing image', tone: 'blue' }];
  switch (machine.state) {
    case 'provisioning': case 'resuming': return [{ text: 'Starting', tone: 'blue' }];
    case 'sleeping': return [{ text: 'Stopping', tone: 'dim' }];
    case 'deleting': return [{ text: 'Removing', tone: 'dim' }];
    case 'error': return [{ text: 'Failed', tone: 'red' }];
    case 'offline': return [{ text: machine.provider !== 'physical' && machine.desiredState === 'offline' ? 'Stopped' : 'Offline', tone: 'dim' }];
    case 'online': {
      const online: Status = { text: 'Online', tone: null };
      if (update.state === null) return [online];
      return [online, update.state === 'failed' ? { text: 'Update failed', tone: wrong } : { text: update.waitingSince === null ? 'Updating' : UPDATE_WAITS, tone: 'blue' }];
    }
  }
}
function StatusText({ status }: { status: readonly Status[] }) {
  return <span className="inline-flex flex-wrap items-center gap-x-2.5 whitespace-normal">{status.map(({ text, tone }) => <span key={text} className="inline-flex items-center gap-1.5">{tone === null ? null : <StatusDot color={tone} />}{text}</span>)}</span>;
}

/** The people and bots in `projectId`, by principal id; null while no project is picked or they load. */
function useMembersOf(projectId: string | null): ReadonlySet<string> | null {
  const [read, setRead] = useState<{ projectId: string; members: ReadonlySet<string> } | null>(null);
  useEffect(() => {
    if (projectId === null) return;
    let live = true;
    void rpcClient.projects.members.list({ projectId }).then((answer) => { if (live && answer.status === 'ok') setRead({ projectId, members: new Set(answer.value.map(({ principalId }) => principalId)) }); });
    return () => { live = false; };
  }, [projectId]);
  return read !== null && read.projectId === projectId ? read.members : null;
}

interface StartsHere { home: SettingsMachineView | null; mayStart(machine: SettingsMachineView): boolean; saving: boolean; toggle(machine: SettingsMachineView): Promise<void> }
/** The viewer's default machine, and the switch that sets it: it saves at once and can be undone. */
function useStartsHere({ settings, onSave, machines, viewerId, said, failed }: Pick<SettingsPageProps, 'settings' | 'onSave' | 'machines'> & { viewerId: string | null; said(text: string, undo: () => Promise<void>): void; failed(text: string): void }): StartsHere {
  const [saving, setSaving] = useState(false);
  // An Undo pressed later saves over the settings of that moment.
  const latest = useRef({ settings, onSave });
  latest.current = { settings, onSave };
  const keep = (machineId: UserSettings['defaults']['machineId']) => {
    const now = latest.current;
    return now.onSave({ ...now.settings, defaults: { ...now.settings.defaults, machineId } });
  };
  const mayStart = (machine: SettingsMachineView) => machine.owner === undefined || machine.owner === viewerId;
  const before = settings.defaults.machineId;
  const home = machines.find((machine) => machine.id === before && mayStart(machine)) ?? null;
  const toggle = async (machine: SettingsMachineView) => {
    const off = home?.id === machine.id;
    setSaving(true);
    try {
      await keep(off ? null : machine.id);
      said(off ? 'GitSpace chooses where your new work starts.' : `Your new work starts on ${machine.label}${home ? `, and not on ${home.label} any more` : ''}.`, () => keep(before));
    } catch (error) { failed(refusalOf(error, 'Save where your new work starts')); }
    finally { setSaving(false); }
  };
  return { home, mayStart, saving, toggle };
}

/** `whose`: You › Machines (`yours`) or Team › Machines (`team`). */
export function MachinesSettings({ whose, heading, settings, onSave, projects, deployment, cloudImageError, ...calls }: MachineCalls & Pick<SettingsPageProps, 'settings' | 'onSave' | 'projects' | 'deployment' | 'cloudImageError'> & { whose: 'yours' | 'team'; heading: SettingsHeading }) {
  const { machines, machineViewer, machinePeople, cloudImages, cloudImageDefault } = calls;
  const viewerId = machineViewer?.principalId ?? null;
  // Owners and Admins manage every machine (`account.resources`); anyone manages their own.
  const manager = machineViewer === null || whyAccount(machineViewer.accountRole, 'account.resources') === null;
  const directory = useAccountDirectorySnapshot().value;
  const { project, picker } = useSettingsProject(projects);
  const members = useMembersOf(whose === 'team' ? project : null);
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const start = useStartsHere({ settings, onSave, machines, viewerId, said, failed });
  const [picked, setPicked] = useState<Scope>('all');
  const [filter, setFilter] = useState('');
  const projectName = (id: string) => directory?.projects.find((entry) => entry.id === id)?.name ?? projects.find((entry) => entry.id === id)?.name ?? id;
  const runsOf = (machineId: string): NamedRun[] => directory ? machineRuns(machineId, directory).map((run) => ({ ...run, project: projectName(run.projectId) })) : [];
  const flows = useMachineFlows(calls, { runsOf, mine: whose === 'yours', said, failed, onAdded: (machineId, owner) => {
    if (whose === 'team' || owner === 'mine') { open(machineId); return; }
    const url = settingsForUrl('machines', null);
    url.searchParams.set(SETTINGS_ITEM_PARAM, machineId);
    navigateProductUrl(url);
  } });
  useNeedAction((does, item) => {
    if (item === null || (does !== 'continue' && does !== 'back' && does !== 'other')) return false;
    flows.open({ kind: does, machineId: item });
    return true;
  }, machines.length > 0 && cloudImages.length > 0);
  // A setup to approve or decline is on the computer's panel, which a computer that was removed no longer has.
  useNeedAction((does, item) => {
    if (item === null || !/^(?:approve|decline):/u.test(does) || machines.some(({ id }) => id === item)) return false;
    failed('That computer isn’t connected any more, so there is nothing to approve or decline.');
    close();
    return true;
  }, machineViewer !== null);

  const items = machines.filter((machine) => whose === 'team' || (machine.owner === undefined ? !manager : machine.owner === viewerId)).map((machine): MachineItem => {
    const update = machineUpdate(deployment, machine.id);
    const image = cloudImages.find(({ machineId }) => machineId === machine.id);
    const { owner } = machine;
    const person = owner === undefined ? undefined : machinePeople.find(({ principalId }) => principalId === owner)?.name;
    const features = deployment?.machineFeatures?.[machine.id] ?? [];
    const sandbox = machine.state === 'online' ? reportedCommandSandbox(features) : null;
    const apart: Status[] = sandbox !== null && commandSandboxWarns(sandbox, owner === undefined) ? [{ text: `Sandbox: ${commandSandboxLabel(sandbox, owner === undefined)}`, tone: manager || owner === viewerId ? 'orange' : 'dim' }] : [];
    return {
      id: machine.id, name: machine.label, machine, update, image, features, runs: runsOf(machine.id).filter((run) => project === null || run.projectId === project),
      status: [...machineStatus(machine, image, update, manager || owner === viewerId), ...apart],
      whose: owner === undefined ? 'The team' : owner === viewerId ? 'You' : person ?? (machinePeople.length ? 'Someone who left' : 'Someone'),
      badge: <ScopeBadge whose={owner === undefined ? 'team' : owner === viewerId ? 'yours' : { name: person ?? 'Someone' }} />,
      detail: [machineKind(machine), update.running !== null && update.outdated ? `GitSpace ${update.running}, out of date` : null, start.home?.id === machine.id ? 'Your new work starts here' : null].filter((part) => part !== null).join(' · '),
    };
  });
  const words = (item: MachineItem) => [item.name, item.detail, item.whose, ...item.status.map(({ text }) => text), ...item.runs.map(({ name }) => name)].join(' ').toLowerCase();
  const found = items.filter((item) => words(item).includes(filter.trim().toLowerCase())).filter(({ machine: { owner }, runs }) =>
    project === null || owner === undefined || owner === viewerId || runs.length > 0 || members?.has(owner) === true);
  const within = (scope: Scope) => found.filter(({ machine: { owner } }) => scope === 'all' || (scope === 'team' ? owner === undefined : scope === 'yours' ? owner === viewerId : owner !== undefined));
  const scopes: readonly Scope[] = whose === 'team' ? ['all', 'team', 'people'] : manager ? [] : ['all', 'yours', 'team'];
  const scope = scopes.includes(picked) ? picked : 'all';
  const needs = (item: MachineItem) => item.status.some(({ tone }) => tone === 'orange' || tone === 'red') ? 0 : 1;
  const shown = within(scope).sort((left, right) => needs(left) - needs(right) || left.name.localeCompare(right.name));
  const named = whose === 'team' || !manager;
  const columns: ListColumn<MachineItem>[] = [
    ...(named ? [{ id: 'whose', label: 'Belongs to', width: 140, cell: (item: MachineItem) => item.badge, by: (item: MachineItem) => item.whose }] : []),
    // A narrow list has no Belongs to column, so whose it is sits under the status there.
    { id: 'status', label: 'Status', width: 170, stays: true, cell: (item) => <><StatusText status={item.status} />{named ? <div className="hidden pt-1 @max-[620px]:block">{item.badge}</div> : null}</>, by: (item) => item.status.map(({ text }) => text).join(' ') },
    { id: 'runs', label: 'Workspaces', width: 110, cell: (item) => item.runs.length || 'None', by: (item) => -item.runs.length },
  ];
  const groups = project === null ? [{ title: null, items: shown }]
    : [{ title: `Running ${projectName(project)}’s workspaces`, items: shown.filter(({ runs }) => runs.length > 0) }, { title: 'Other machines it can use', items: shown.filter(({ runs }) => runs.length === 0) }];

  const add = whose === 'team' ? <DropdownMenu>
    <DropdownTrigger render={<Button variant="primary" leadingIcon={glyph(Plus)} trailingIcon={glyph(ChevronDown)}>Add machine</Button>} />
    <DropdownContent className="w-[240px]" align="end" sideOffset={4}>
      <MenuItem index={0} label="Add a computer…" onSelect={() => flows.open({ kind: 'add' })} />
      <MenuItem index={1} label="Create a cloud machine…" onSelect={() => flows.open({ kind: 'create' })} />
    </DropdownContent>
  </DropdownMenu> : <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => flows.open({ kind: 'add' })}>Add a computer…</Button>;
  const teamHas = machines.some(({ owner }) => owner === undefined);
  // No machine is known until the directory is: an unread one never says there is none.
  const empty = directory === undefined && machines.length === 0 ? <EmptyState title="Loading machines…" />
    : filter.trim() ? <EmptyState title={`No machine matches “${filter.trim()}”`} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} />
    : items.length ? <EmptyState title={NOTHING_IN[scope]} action={scope === 'people' ? undefined : add} />
    : whose === 'yours' && teamHas ? <EmptyState title="No computer of your own." description="Team machines already run your work." action={add} />
    : <EmptyState title="There is no machine to run your work yet." description={whose === 'team' ? 'Add your computer, or create a cloud machine for the team.' : manager ? 'Add your computer, or create a cloud machine under Team.' : 'Add your computer, or ask an Owner or Admin to add a team machine.'} action={add} />;
  const at = items.find(({ id }) => id === openId);
  return <SettingsCanvas {...heading} picker={picker} line={line} actions={shown.length || filter ? add : undefined}
    description={whose === 'yours' && !manager ? <>Where <Term of="workspace">workspaces</Term> run. A person’s own machine runs only workspaces they’re <Term of="driving">driving</Term>.</> : heading.description}
    panel={at ? <MachinePanel key={at.id} item={at} project={project === null ? null : projectName(project)} viewerId={viewerId} manager={manager} launches={machineViewer === null || whyAccount(machineViewer.accountRole, 'account.source') === null} teamImage={cloudImageDefault?.image ?? null} flows={flows} start={start} line={line} onClose={close} /> : null}>
    {!manager && scope === 'all' && project === null && !filter && shown.length > 0 && within('yours').length === 0 ? <div className="mb-3"><Hint>No computer of your own. Team machines already run your work.</Hint></div> : null}
    <ListBar>
      {items.length && scopes.length ? <ListTabs<Scope> label="Belongs to" tabs={scopes.map((id) => ({ id, label: SCOPE_LABEL[id], count: within(id).length }))} current={scope} onPick={setPicked} /> : null}
      <ListFilter rows={items.length} value={filter} onChange={setFilter} label="Filter machines" />
    </ListBar>
    {shown.length ? <ItemList label="Machines" columns={columns} groups={groups} openId={openId} onOpen={open} /> : empty}
    {shown.length ? <div className="mt-4"><Note>{whose === 'team' ? TEAM_PLACEMENT : placement('the one you chose')}</Note></div> : null}
    {whose === 'team' ? <div className="mt-6 flex flex-col gap-2">
      <Rows label="Cloud image"><Row title="Cloud image" description={cloudImageDefault ? <>{cloudImageDefault.kind === 'custom' ? 'Your own image' : 'Platform default'}, pinned at <span className="font-mono" title={cloudImageDefault.image}>{shortImage(cloudImageDefault.image)}</span></> : 'What new cloud machines start from.'}>
        <Button variant="tertiary" size="compact" aria-label="Change the cloud image…" disabled={flows.busy('default-image')} onClick={() => flows.open({ kind: 'default-image' })}>Change…</Button>
      </Row></Rows>
      {cloudImageError ? <FlowError>{cloudImageError}</FlowError> : null}
    </div> : null}
    {flows.dialogs}
  </SettingsCanvas>;
}

/** How many of a machine's workspaces its panel names before the rest fold. */
const WORKSPACES_SHOWN = 3;

/** One machine. `project`: the name of the project picked at the top, whose workspaces it lists; null for every one the
 * viewer sees. `launches`: the viewer may launch a release (Owners). */
function MachinePanel({ item, project, viewerId, manager, launches, teamImage, flows, start, line, onClose }: {
  item: MachineItem; project: string | null; viewerId: string | null; manager: boolean; launches: boolean; teamImage: string | null; flows: MachineFlows; start: StartsHere; line: ReactNode; onClose(): void;
}) {
  const { machine, runs, status, update, image, features } = item;
  const shared = machine.owner === undefined;
  const sandbox = reportedCommandSandbox(features), containers = reportedContainers(features), copies = reportedHomeCopies(features);
  // A machine that is off says nothing new, and one that reported nothing yet isn't known to lack it.
  const warns = machine.state === 'online' && sandbox !== null && commandSandboxWarns(sandbox, shared);
  const { id, label, owner } = machine;
  const [all, setAll] = useState(false);
  const cloud = machine.kind === 'sandbox';
  const manages = manager || owner === viewerId;
  const theirs = owner !== undefined && owner !== viewerId;
  const operation = cloudImageOperationActive(image) ? image?.operation ?? null : null;
  const busy = flows.busy(id);
  const settings = useCommandSettings(id, busy);
  // Until somebody chooses, a Mac's is off and every other computer's on.
  const setting = settings.value?.commandSandbox ?? (sandbox === null ? null : sandbox === 'untried' ? 'off' : 'on');
  // One out of step comes first and never folds.
  const ordered = [...runs].sort((left, right) => Number(left.outOfStep === null) - Number(right.outOfStep === null));
  const folded = Math.max(WORKSPACES_SHOWN, runs.filter(({ outOfStep }) => outOfStep !== null).length);
  const again = update.to === null ? 'the update' : update.to;
  const footer = !manages || operation !== null || machine.state === 'deleting' ? null : <>
    {cloud && machine.state === 'online' ? <Button variant="tertiary" size="compact" disabled={busy} onClick={() => flows.open({ kind: 'stop', machineId: id })}>Stop…</Button> : null}
    {cloud && (machine.state === 'offline' || machine.state === 'error') ? <Button variant="tertiary" size="compact" loading={busy} disabled={busy} onClick={() => flows.start(machine)}>Start</Button> : null}
    <Button variant="ghost" size="compact" className="ml-auto text-destructive" disabled={busy} onClick={() => flows.open({ kind: 'destroy', machineId: id })}>{cloud ? 'Destroy…' : 'Remove…'}</Button>
  </>;
  return <SidePanel id={id} title={label} badge={item.badge} detail={<><StatusText status={status} /><span>{machineKind(machine)}</span></>} line={line} footer={footer} onClose={onClose}>
    {operation === null ? null : <Callout warn={manager && operation.error !== null} title={operation.error ? 'Blocked.' : 'Its image is changing.'} actions={manager ? <>
      <Button variant="primary" size="compact" disabled={busy} onClick={() => flows.open({ kind: 'continue', machineId: id })}>Continue the change…</Button>
      {image && cloudImageOperationCancellable(image) ? <Button variant="tertiary" size="compact" disabled={busy} onClick={() => flows.open({ kind: 'back', machineId: id })}>Go back to the old image…</Button>
        : <Button variant="tertiary" size="compact" disabled={busy} onClick={() => flows.open({ kind: 'other', machineId: id })}>Use another image…</Button>}
    </> : undefined}>
      <span>{operation.error ? 'Its image change stopped partway, so no new work can start here.' : 'No new work starts here until that is done.'}{manager ? '' : ' Owners and Admins can finish it.'}</span>
      {operation.error ? <span>{operation.error}</span> : null}
      {operation.discardApproval ? <span>{operation.discardReceipt ? 'It was stopped without saving, as someone allowed. Only what GitSpace saved last comes back.' : 'Someone allowed it to go on even if its work can’t be saved.'}</span> : null}
    </Callout>}
    {machine.error ? <Callout warn={manages} title={machine.state === 'error' ? 'It stopped with an error.' : 'It reported an error.'}><span>{machine.error}</span>{machine.state === 'error' && manages && cloud ? <span>Start it again, or destroy it.</span> : null}</Callout> : null}
    {update.state === 'failed' ? <Callout warn={manages} title={`Update failed: ${update.reason ?? 'the machine gave no reason'}`} actions={manager ? <Button variant="tertiary" size="compact" onClick={() => navigateProductUrl(settingsForUrl('source', null))}>Open Releases</Button> : undefined}>
      <span>It keeps running {update.running ?? 'the release it has'}, and won’t try {again} again by itself.{manages ? ` Fix that, then ${launches ? 'launch' : 'ask an Owner to launch'} ${again} again.` : ''}</span>
    </Callout> : null}
    {update.waitingSince !== null && machine.state === 'online' ? <Callout title={`${UPDATE_WAITS}.`}>
      <span>It has waited since {new Date(update.waitingSince).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} to update to {update.to ?? 'another release'}. After {UPDATE_HOLD_LIMIT_MS / 60_000} minutes it updates anyway, and goes on with its work after that.</span>
    </Callout> : null}
    {machine.state === 'offline' && !cloud ? <Callout title="Offline."><span>GitSpace can’t reach it. Work saved only there stays on it until it is back.{update.outdated && update.running ? ` It runs ${update.running}, and can’t update while it is offline.` : ''}</span></Callout> : null}
    {warns ? <Callout warn={manages} title={`Command sandbox: ${commandSandboxLabel(sandbox, shared)}.`}>
      <span>{commandSandboxDetail(sandbox, shared, manager)}</span>
      {sandbox === 'restart' && cloud ? <span>For a cloud machine, that is Stop and then Start.</span> : null}
      {sandbox === 'earlier' ? <EarlierPrograms outside={reportedOutside(features)} runs={runs} label={label} onEnd={manager ? async () => {
        const answer = await rpcClient.machine.endEarlierPrograms({ machineId: id });
        if (answer.status === 'error') throw answer.error;
      } : null} /> : null}
    </Callout> : null}
    <PanelSection title={`Workspaces${project === null ? '' : ` in ${project}`} · ${runs.length}`}>
      {runs.length ? <ul className="flex flex-col gap-1.5">{(all ? ordered : ordered.slice(0, folded)).map((run) => <li key={`${run.projectId}/${run.workspaceId ?? ''}`} className="flex flex-col gap-1">
        <span className="flex items-baseline justify-between gap-3"><span className="min-w-0 truncate">{run.name}</span><span className="shrink-0 text-caption text-muted-foreground">{run.project}</span></span>
        {run.outOfStep ? <OutOfStepNotice machine={label} state={run.outOfStep} /> : null}
      </li>)}</ul> : <Hint>{manager || project !== null ? 'None on it now.' : 'None of your projects’ workspaces are on it now.'}</Hint>}
      {runs.length > folded ? <div><Button variant="ghost" size="compact" aria-expanded={all} onClick={() => setAll((now) => !now)}>{all ? 'Show fewer' : `Show all ${runs.length}`}</Button></div> : null}
    </PanelSection>
    {start.mayStart(machine) ? <PanelSection title="New work">
      <Switch label="Start my new work here when it’s online" checked={start.home?.id === id} disabled={start.saving} onToggle={() => void start.toggle(machine)} />
      {start.home !== null && start.home.id !== id ? <Hint>Now it starts on {start.home.label}.</Hint> : null}
    </PanelSection> : null}
    {manages && machine.state === 'online' ? <MachineLoad machineId={id} /> : null}
    {manages ? <ProfilesOnMachine machine={{ id, label, owner: owner ?? null }} /> : null}
    <PanelSection title="Who can use it">
      <Summary rows={[['Runs', owner === undefined ? 'Anyone’s workspaces' : theirs ? `Only workspaces ${item.whose} is driving` : <>Only workspaces you’re <Term of="driving">driving</Term></>],
        ['Belongs to', <span key="owner" className="flex flex-wrap items-center justify-between gap-2">{item.whose}{manager ? <Button variant="tertiary" size="compact" disabled={busy} onClick={() => flows.open({ kind: 'give', machineId: id })}>Give to…</Button> : null}</span>]]} />
      <Switch label="Agents can choose this machine" checked={machine.agentsMayAttach !== false} disabled={!manages || busy} onToggle={() => flows.attach(machine)} />
      {owner === undefined ? manages ? null : <Hint>Owners and Admins manage team machines.</Hint> : <Hint>Runs on {label} get only the secrets {theirs ? item.whose : 'you'} may use. Use a team machine for the rest.</Hint>}
    </PanelSection>
    <PanelSection title="Command sandbox">
      <Summary rows={[['Now', commandSandboxLabel(sandbox, shared)],
        ['Setting', <span key="setting" className="flex flex-wrap items-center justify-between gap-2">{settings.value === null ? settings.error ?? 'Reading…' : setting === null ? 'Not chosen' : SANDBOX_SETTING[setting]}{manager && settings.value !== null ? <Button variant="tertiary" size="compact" aria-label="Change the command sandbox…" disabled={busy} onClick={() => flows.open({ kind: 'sandbox', machineId: id, now: setting, mac: features.includes(NO_LOGINS_FEATURE) })}>Change…</Button> : null}</span>]]} />
      {warns ? null : <Hint>{commandSandboxDetail(sandbox, shared, manager)}</Hint>}
      {containers ? <Hint>{containersDetail(containers)}</Hint> : null}
      {copies ? <Hint>{homeCopiesDetail(copies)}</Hint> : null}
    </PanelSection>
    {cloud || !manages || theirs ? null : shared ? <PanelSection title="Logins"><Hint>{runsBare(sandbox) ? BARE_LOGINS : features.includes(NO_LOGINS_FEATURE) ? 'Commands have none of this computer’s logins, and GitSpace can’t let one in on a Mac yet.' : 'Commands have none of this computer’s logins. Once it is somebody’s own (Give to… above), that person can let a project use one.'}</Hint></PanelSection>
      : <MachineLogins machine={machine} features={features} settings={settings} />}
    {machine.notes || manages ? <PanelSection title="Notes for agents">
      {machine.notes ? <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{machine.notes}</p> : <Hint>None. Say what this machine is for.</Hint>}
      {manages ? <div><Button variant="tertiary" size="compact" disabled={busy} onClick={() => flows.open({ kind: 'notes', machineId: id })}>Edit notes…</Button></div> : null}
    </PanelSection> : null}
    {manages && cloud ? <PanelSection title="Image">
      <code className="font-mono text-caption [overflow-wrap:anywhere]">{image?.currentImage ?? teamImage ?? 'Not known yet'}</code>
      {operation !== null && image?.desiredImage && image.desiredImage !== image.currentImage ? <Hint>It is changing to <code className="font-mono [overflow-wrap:anywhere]">{image.desiredImage}</code></Hint> : null}
      <Hint>Its disk is temporary. GitSpace saves workspaces, not installed packages, ignored files or the home folder. Put tools you always need in the image.</Hint>
      {manager && machine.state === 'online' && operation === null ? <div><Button variant="tertiary" size="compact" disabled={busy} onClick={() => flows.open({ kind: 'image', machineId: id })}>Change image…</Button></div> : null}
    </PanelSection> : null}
    <PanelSection title="Details">
      <Summary rows={[['GitSpace', update.running === null ? 'Release unknown' : `${update.running}${update.outdated ? ', out of date' : ''}`], ['Machine ID', <code key="id" className="font-mono text-caption">{id}</code>]]} />
    </PanelSection>
  </SidePanel>;
}

/** A machine's processor, memory and disk now, read again every 15 s while its panel is open; nothing until it reports. */
function MachineLoad({ machineId }: { machineId: string }) {
  const [telemetry, setTelemetry] = useState<FleetMachineDefinition['telemetry']>(undefined);
  const read = () => void rpcClient.machines({}).then((answer) => { if (answer.status === 'ok') setTelemetry(answer.value.find(({ id }) => id === machineId)?.telemetry); }, () => undefined);
  useEffect(read, [machineId]);
  useVisibleInterval(read, 15_000);
  if (!telemetry) return null;
  return <PanelSection title="Load"><div className="grid grid-cols-3 gap-3">
    <ResourceGauge label="CPU" percent={telemetry.cpu.percent} /><ResourceGauge label="Memory" percent={telemetry.memory.percent} /><ResourceGauge label="Disk" percent={telemetry.disk.percent} />
  </div></PanelSection>;
}

/** First-run setup's Machine step: the machines there are, and the two ways to add one. */
export function MachineSetup(props: SettingsPageProps) {
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const flows = useMachineFlows(props, { runsOf: () => [], mine: false, said, failed, onAdded: () => undefined });
  return <div className="flex flex-col gap-4">
    {props.machines.length ? <Rows label="Machines">{props.machines.map((machine, index) => <Row key={machine.id} index={index} title={machine.label} description={machineKind(machine)}>
      <span className="text-caption"><StatusText status={machineStatus(machine, props.cloudImages.find(({ machineId }) => machineId === machine.id), machineUpdate(props.deployment, machine.id), true)} /></span>
    </Row>)}</Rows> : <Note>No machine yet. You can finish setup now and add one later.</Note>}
    <div className="flex flex-wrap gap-2">
      <Button variant="secondary" onClick={() => flows.open({ kind: 'add' })}>Add a computer…</Button>
      <Button variant="secondary" onClick={() => flows.open({ kind: 'create' })}>Create a cloud machine…</Button>
    </div>
    {line}
    {flows.dialogs}
  </div>;
}

/** First-run setup's last step: where the viewer's new work starts, kept in the setup's draft. */
export function NewWorkSetup({ settings, machines, machineViewer, onChange }: Pick<SettingsPageProps, 'settings' | 'machines' | 'machineViewer' | 'onChange'>) {
  const choices = [{ id: '', label: 'GitSpace chooses' }, ...machines.filter(({ owner }) => owner === undefined || owner === machineViewer?.principalId)];
  return <div className="flex flex-col gap-3">
    <Rows label="New work"><Row title="Where your new work starts" description="When it’s online.">
      <Select value={settings.defaults.machineId ?? ''} onValueChange={(value) => onChange({ ...settings, defaults: { ...settings.defaults, machineId: value || null } })}>
        <SelectTrigger aria-label="Where your new work starts" /><SelectContent>{choices.map((machine, index) => <SelectItem key={machine.id} value={machine.id} index={index}>{machine.label}</SelectItem>)}</SelectContent>
      </Select>
    </Row></Rows>
    <Note>{placement('the one you choose')}</Note>
  </div>;
}
