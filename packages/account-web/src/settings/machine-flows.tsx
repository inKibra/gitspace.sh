// What Settings › Machines does to machines, each change in its dialog: stop, destroy or remove, change the image and
// finish a change that stopped partway, its command sandbox, notes, giving a machine to someone, and creating one. One
// slow change blocks only its own machine. A stop or destroy that would lose work the cloud couldn't save is refused with
// what it would lose, and goes on only once the machine's name is typed.
import { InputCopy, Select, SelectContent, SelectItem, SelectTrigger, Switch, useShape } from '@gitspace/ui';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cloudImageSelectionSchema, type CloudImageSelection } from '@gitspace/protocol/cloud-image';
import { commandSandboxSettingSchema, type CommandSandboxSetting } from '@gitspace/protocol/deployment';
import type { MachineDiscardRequired } from '@gitspace/protocol/machine-discard';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import type { MachineRun } from '../machine-runs.js';
import { rpcClient } from '../rpc-client.js';
import type { SettingsMachineView, SettingsPageProps } from './props.js';
import { AddComputer } from './add-computer.js';
import { ActionDialog, Callout, ChoiceCards, Facts, Field, FlowError, Hint, refusalOf, Summary, TypedName } from './team-kit.js';

/** The calls that change machines, and what their dialogs show. */
export type MachineCalls = Pick<SettingsPageProps, 'machines' | 'onUpdateMachine' | 'onSetMachineAgentAttach' | 'onSetMachineCommandSandbox' | 'onCreateSandbox' | 'onControlMachine' | 'onDestroyMachine' | 'onRemoveMachine' | 'cloudImages' | 'cloudImageDefault' | 'onChangeCloudImage' | 'onRecoverCloudImage' | 'onSetCloudImageDefault' | 'machineViewer' | 'machinePeople' | 'onSetMachineOwner'>;
/** A machine's dialogs, by its id, and those about none. `back`: to the image it had. `other`: finish its change with
 * another image. `now`: the setting that applies, null where that isn't known; `mac`: its computer is one. */
export type MachineFlow = { kind: 'stop' | 'destroy' | 'image' | 'continue' | 'back' | 'other' | 'notes' | 'give'; machineId: string } | { kind: 'sandbox'; machineId: string; now: CommandSandboxSetting | null; mac: boolean } | { kind: 'add' | 'create' | 'default-image' };
/** A workspace on a machine with its project's name. */
export interface NamedRun extends MachineRun { project: string }
type Discard = Pick<MachineDiscardRequired, 'message' | 'confirmation' | 'workspaces'>;

const PLATFORM: CloudImageSelection = { kind: 'platform-default' };
const isImage = (selection: CloudImageSelection): boolean => cloudImageSelectionSchema.safeParse(selection).success;
/** An image as people can tell two apart: its digest, shortened. */
export function shortImage(image: string): string {
  const digest = image.split('@sha256:')[1];
  return digest === undefined ? image : `sha256:${digest.slice(0, 6)}…${digest.slice(-4)}`;
}
/** The type of machine people see. */
export const machineKind = (machine: SettingsMachineView): string => machine.kind === 'sandbox' ? 'Cloud machine' : 'Computer';

/** The image a cloud machine starts from: the platform's, or one of the team's own by its digest. */
function ImageChoice({ selection, onChange }: { selection: CloudImageSelection; onChange(selection: CloudImageSelection): void }) {
  return <>
    <ChoiceCards label="Image" value={selection.kind} onChange={(kind) => onChange(kind === 'custom' ? { kind, image: '' } : PLATFORM)} choices={[
      { id: 'platform-default', title: 'Platform default', detail: 'Pinned to today’s version.' },
      { id: 'custom', title: 'Your own image', detail: 'From any registry, by digest. It needn’t start from ours.' },
    ]} />
    {selection.kind === 'custom' ? <Field label="Image" value={selection.image} placeholder="registry.example.com/team/image@sha256:…" onChange={(image) => onChange({ kind: 'custom', image: image.trim() })}
      error={selection.image !== '' && !isImage(selection) ? 'Give the image by its registry and its 64-character sha256 digest, not a tag.' : null} /> : null}
  </>;
}

/** The workspaces a change stops, by name. */
function WorkspacesOn({ runs }: { runs: readonly NamedRun[] }) {
  if (!runs.length) return null;
  const named = runs.slice(0, 5).map((run) => `${run.name}, ${run.project}`);
  return <Facts title={`${runs.length} ${runs.length === 1 ? 'workspace' : 'workspaces'} on it`} items={runs.length > named.length ? [...named, `and ${runs.length - named.length} more`] : named} />;
}
const NEW_DISK = <Summary rows={[['Its disk', 'Replaced by one from the new image. Installed packages are lost'], ['Its workspaces', 'They start again on the new disk, as GitSpace last saved them']]} />;

function StopDialog({ machine, runs, act, onClose }: { machine: SettingsMachineView; runs: readonly NamedRun[]; act(): Promise<string | null>; onClose(): void }) {
  return <ActionDialog id="stop-machine" title={`Stop ${machine.label}?`} label="Stop machine" act={act} onClose={onClose} busyText="Saving its workspaces. This can take a minute.">
    <p className="text-body text-foreground">GitSpace saves its workspaces first. Installed packages and files outside a workspace are lost. Start brings the workspaces back on a fresh disk.</p>
    <WorkspacesOn runs={runs} />
  </ActionDialog>;
}

/** Destroys a cloud machine, or removes a paired computer: `machine`'s name is typed, and the workspaces and plugins that
 * lose it are named. */
function GoneDialog({ machine, runs, act, onClose }: { machine: SettingsMachineView; runs: readonly NamedRun[]; act(): Promise<string | null>; onClose(): void }) {
  const [typed, setTyped] = useState('');
  const [plugins, setPlugins] = useState<readonly string[]>([]);
  useEffect(() => {
    let live = true;
    void rpcClient.mcp.connections.list({}).then((read) => {
      if (live && read.status === 'ok') setPlugins(read.value.filter(({ target }) => target.kind === 'machine' && target.machineId === machine.id).map(({ label }) => label));
    });
    return () => { live = false; };
  }, [machine.id]);
  const cloud = machine.kind === 'sandbox';
  return <ActionDialog id={cloud ? 'destroy-machine' : 'remove-machine'} title={`${cloud ? 'Destroy' : 'Remove'} ${machine.label}?`} label={cloud ? 'Destroy machine' : 'Remove machine'} ready={typed === machine.label} act={act} onClose={onClose}
    busyText={cloud ? 'Saving its workspaces. This can take a minute.' : undefined}>
    <p className="text-body text-foreground">{cloud ? 'Its disk is deleted. This can’t be undone.'
      : `${machine.state === 'offline' ? 'It is offline, so work saved only there stays on it. Its workspaces can start on another machine as GitSpace last saved them.' : 'Its workspaces come off it, and can start on another machine.'} Files on the computer stay where they are. To use it again, pair it again.`}</p>
    <WorkspacesOn runs={runs} />
    {plugins.length ? <Facts title="Plugins that stop working" items={plugins} /> : null}
    {cloud ? null : <div className="flex flex-col gap-1.5"><Hint>If you still have this computer, run this on it too. It stops GitSpace there.</Hint><InputCopy value="gitspace machine remove" /></div>}
    <TypedName name={machine.label} value={typed} onChange={setTyped} />
  </ActionDialog>;
}

/** The refusal to lose work: nothing changed yet, and it goes on only once the machine's name is typed. */
function UnsavedDialog({ discard, name, nameOf, act, onClose }: { discard: Discard; name: string; nameOf(workspace: Discard['workspaces'][number]): string; act(): Promise<string | null>; onClose(): void }) {
  const [typed, setTyped] = useState('');
  const destroys = discard.confirmation.action === 'destroy';
  return <ActionDialog id="unsaved-work" title={`Unsaved work on ${name}`} description="GitSpace couldn’t save this work, so nothing has changed yet." label={destroys ? 'Discard and destroy' : 'Discard and stop'} close="Keep the machine" ready={typed === name} act={act} onClose={onClose}>
    <FlowError>{discard.message}</FlowError>
    <Facts title="What would be lost" items={discard.workspaces.map((workspace) => `${nameOf(workspace)}: changes not pushed`)} />
    <Summary rows={destroys ? [['Its disk', 'Deleted'], ['Its workspaces', 'They can start on another machine as GitSpace last saved them']]
      : [['Its disk', 'Deleted. Start gives it a fresh one'], ['Its workspaces', 'Start brings them back as GitSpace last saved them']]} />
    <TypedName name={name} value={typed} onChange={setTyped} />
  </ActionDialog>;
}

function ImageDialog({ machine, runs, act, onClose }: { machine: SettingsMachineView; runs: readonly NamedRun[]; act(selection: CloudImageSelection): Promise<string | null>; onClose(): void }) {
  const [selection, setSelection] = useState(PLATFORM);
  return <ActionDialog id="change-image" title={`Change ${machine.label}’s image`} label="Save workspaces and change image" ready={isImage(selection)} act={() => act(selection)} onClose={onClose}
    busyText="Preparing the image and saving its workspaces. This can take several minutes.">
    <ImageChoice selection={selection} onChange={setSelection} />{NEW_DISK}<WorkspacesOn runs={runs} />
  </ActionDialog>;
}

/** Finishes a stopped image change with another image, for when the new one doesn't start. `lose`: goes on even if the
 * machine's work can't be saved. */
function OtherImageDialog({ machine, runs, act, onClose }: { machine: SettingsMachineView; runs: readonly NamedRun[]; act(selection: CloudImageSelection, lose: boolean): Promise<string | null>; onClose(): void }) {
  const [selection, setSelection] = useState(PLATFORM);
  const [lose, setLose] = useState(false);
  return <ActionDialog id="other-image" title={`Finish ${machine.label}’s change with another image?`} description="For when the new image doesn’t start. No new work starts here until this is done." label="Save workspaces and use this image" ready={isImage(selection)}
    act={() => act(selection, lose)} onClose={onClose} busyText="Preparing the image and saving its workspaces. This can take several minutes.">
    <ImageChoice selection={selection} onChange={setSelection} />
    <Switch label="Go on even if saving fails" checked={lose} onToggle={() => setLose((now) => !now)} />
    {lose ? <Callout warn title="Work since the last save would be lost."><span>GitSpace stops the machine and brings back only what it saved last. Edits since then, installed packages and other files on the disk are lost. This can’t be undone.</span></Callout>
      : <Hint>Leave this off unless nothing else works.</Hint>}
    {NEW_DISK}<WorkspacesOn runs={runs} />
  </ActionDialog>;
}

function DefaultImageDialog({ act, onClose }: { act(selection: CloudImageSelection): Promise<string | null>; onClose(): void }) {
  const [selection, setSelection] = useState(PLATFORM);
  return <ActionDialog id="default-image" title="Change the cloud image" description="New cloud machines use this image. Those you already have keep theirs." label="Check and pin image" ready={isImage(selection)} act={() => act(selection)} onClose={onClose}
    busyText="Checking that GitSpace can start this image. This can take several minutes.">
    <ImageChoice selection={selection} onChange={setSelection} />
    <Hint>GitSpace checks that it can start this image before it pins it.</Hint>
  </ActionDialog>;
}

function CreateDialog({ teamImage, act, onClose }: { teamImage: string | null; act(selection: CloudImageSelection | undefined): Promise<string | null>; onClose(): void }) {
  const [team, setTeam] = useState(true);
  const [selection, setSelection] = useState(PLATFORM);
  return <ActionDialog id="create-cloud-machine" title="Create a cloud machine" description="It belongs to the team. Its disk is temporary: stopping keeps workspaces, not installed packages." label="Create cloud machine" ready={team || isImage(selection)}
    act={() => act(team ? undefined : selection)} onClose={onClose} busyText="Starting it. This can take a few minutes.">
    <Switch label="Use the team’s image" checked={team} onToggle={() => setTeam((now) => !now)} />
    {team ? teamImage ? <Hint>Pinned at <span className="font-mono" title={teamImage}>{shortImage(teamImage)}</span></Hint> : null : <ImageChoice selection={selection} onChange={setSelection} />}
    <Hint>Cloudflare may charge for it.</Hint>
  </ActionDialog>;
}

function NotesDialog({ machine, act, onClose }: { machine: SettingsMachineView; act(notes: string): Promise<string | null>; onClose(): void }) {
  const shape = useShape();
  const [notes, setNotes] = useState(machine.notes);
  return <ActionDialog id="machine-notes" title={`Notes on ${machine.label}`} description="Agents read these when they choose a machine. Never put a password here." label="Save notes" act={() => act(notes.trim())} onClose={onClose}>
    <textarea aria-label="Notes" rows={4} value={notes} className={`${shape.input} w-full border border-border bg-surface-2 p-2 text-body text-foreground`} onChange={(event) => setNotes(event.currentTarget.value)} />
  </ActionDialog>;
}

const TEAM = 'team';
function GiveDialog({ machine, people, viewerId, act, onClose }: { machine: SettingsMachineView; people: MachineCalls['machinePeople']; viewerId: string | null; act(owner: string | null, name: string): Promise<string | null>; onClose(): void }) {
  const now = machine.owner ?? TEAM;
  const [to, setTo] = useState(now);
  const name = to === viewerId ? 'you' : people.find((person) => person.principalId === to)?.name ?? 'the team';
  const [stops, setStops] = useState<{ owner: string; names: readonly string[] } | { owner: string; refused: string } | null>(null);
  useEffect(() => {
    if (to === now) return;
    let live = true;
    setStops(null);
    const refused = (error: unknown) => { if (live) setStops({ owner: to, refused: refusalOf(error, 'Read which workspaces that changes') }); };
    rpcClient.machine.ownerChange({ machineId: machine.id, owner: to === TEAM ? null : to }).then((answer) => {
      if (answer.status === 'error') refused(answer.error);
      else if (live) setStops({ owner: to, names: answer.value.stops.map((stop) => stop.name) });
    }, refused);
    return () => { live = false; };
  }, [machine.id, now, to]);
  return <ActionDialog id="give-machine" title={`Give ${machine.label} to…`} label="Give" ready={to !== now} act={() => act(to === TEAM ? null : to, name)} onClose={onClose}>
    <Select value={to} onValueChange={(value) => { if (value) setTo(value); }}><SelectTrigger aria-label="Who" className="w-full" />
      <SelectContent>{[{ principalId: TEAM, name: 'The team' }, ...people].map((person, index) => <SelectItem key={person.principalId} value={person.principalId} index={index}>{person.principalId === viewerId ? `${person.name} (you)` : person.name}</SelectItem>)}</SelectContent>
    </Select>
    <p className="text-body text-foreground">{to === TEAM ? 'It runs anyone’s workspaces, and uses the team’s SSH key.'
      : `It runs only workspaces ${to === viewerId ? 'you’re' : `${name} is`} driving, and uses ${to === viewerId ? 'your' : 'their'} SSH key. ${to === viewerId ? 'You' : 'They'} can also open a terminal on it there, which can read everything on the machine.`}</p>
    {to === now ? null : <>
      {stops === null ? <Hint>Reading which workspaces that changes…</Hint> : stops.owner !== to ? null : 'refused' in stops ? <FlowError>{stops.refused}</FlowError>
        : stops.names.length ? <Callout warn title={`No new commands there for ${stops.names.length === 1 ? 'this workspace' : 'these workspaces'}:`}>
          <span>{new Intl.ListFormat('en').format(stops.names)}. {to === viewerId ? 'You aren’t' : `${name} isn’t`} driving {stops.names.length === 1 ? 'it' : 'them'}. What was changed there stays.</span>
        </Callout> : null}
      <Hint>What runs there now keeps running.{machine.owner === undefined || machine.kind !== 'physical' ? '' : ' Any login a project uses there is taken back.'}</Hint>
    </>}
  </ActionDialog>;
}

/** A machine's sandbox setting, in words. */
export const SANDBOX_SETTING: Readonly<Record<CommandSandboxSetting, string>> = { on: 'On', required: 'Required', off: 'Off' };
function SandboxDialog({ machine, now, mac, act, onClose }: { machine: SettingsMachineView; now: CommandSandboxSetting | null; mac: boolean; act(setting: CommandSandboxSetting): Promise<string | null>; onClose(): void }) {
  const [setting, setSetting] = useState(now);
  return <ActionDialog id="machine-sandbox" title={`Command sandbox on ${machine.label}`} description="It keeps commands in one workspace away from other projects, logins and GitSpace’s keys on the machine." label="Save" ready={setting !== now} act={async () => setting && act(setting)} onClose={onClose}>
    <ChoiceCards label="Command sandbox" value={setting ?? ''} onChange={(value) => setSetting(commandSandboxSettingSchema.parse(value))} choices={[
      { id: 'on', title: SANDBOX_SETTING.on, detail: 'As much of it as the computer can apply.' },
      { id: 'required', title: SANDBOX_SETTING.required, detail: 'No commands run unless the computer can apply all of it.' },
      { id: 'off', title: SANDBOX_SETTING.off, detail: 'Nothing keeps projects apart.' },
    ]} />
    {setting === 'off' && now !== 'off' ? <Callout warn title="Projects would no longer be kept apart."><span>Commands in any workspace there could then read and change every project, login and key on it.</span></Callout> : null}
    {now === 'off' && setting !== 'off' ? <Callout warn title="What GitSpace runs there now is ended.">
      <span>Commands and terminals get up to a minute, so save open work first. Declared services start again inside. Other processes people or agents started have to be started again.</span>
      {mac ? <span>Nobody has tried it on a Mac yet. GitSpace tries it there first, and the panel then says what it keeps apart. No logins can be let in on a Mac, so tools such as aws start signed out.</span>
        : <span>The machine says Full once its computer has restarted.</span>}
    </Callout> : null}
  </ActionDialog>;
}

/** What the Machines pages do to a machine: `open` a change's dialog, `start` it, `attach` or stop agents choosing it.
 * `busy`: a change to it runs. `dialogs`: the open one, for the page to draw. */
export interface MachineFlows { open(flow: MachineFlow): void; start(machine: SettingsMachineView): void; attach(machine: SettingsMachineView): void; busy(machineId: string): boolean; dialogs: ReactNode }
/** `runsOf`: what a machine runs. `mine`: Add a computer starts on the viewer's own. `said` and `failed`: the page's
 * change line. `onAdded`: a computer paired. */
export function useMachineFlows(calls: MachineCalls, { runsOf, mine, said, failed, onAdded }: {
  runsOf(machineId: string): readonly NamedRun[]; mine: boolean; said(text: string, undo?: () => Promise<void>): void; failed(text: string): void; onAdded(machineId: string, whose: 'team' | 'mine'): void;
}): MachineFlows {
  const [flow, setFlow] = useState<MachineFlow | null>(null);
  const [discard, setDiscard] = useState<Discard | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const running = useRef(new Set<string>());
  /** Makes one change to `key`, a machine or a dialog about none, and says what it did. Answers its refusal, which the
   * page's line says too: its dialog may be closed by then. */
  const run = async (key: string, operation: string, work: () => Promise<void>, done: string, undo?: () => Promise<void>): Promise<string | null> => {
    if (running.current.has(key)) return 'Something else is still running on it. Try again when that is done.';
    const shown = flow;
    const settle = () => setFlow((now) => now === shown ? null : now);
    running.current.add(key);
    setPending(new Set(running.current));
    try {
      await work();
      settle();
      said(done, undo);
      return null;
    } catch (error) {
      if (rpcErrors.machineDiscardRequired.is(error) && error.data.confirmation.machineId === key) {
        settle();
        setDiscard(error.data);
        return null;
      }
      const refusal = refusalOf(error, operation);
      failed(refusal);
      return refusal;
    } finally {
      running.current.delete(key);
      setPending(new Set(running.current));
    }
  };
  const { onControlMachine, onDestroyMachine, onRemoveMachine, onChangeCloudImage, onRecoverCloudImage, onSetCloudImageDefault, onUpdateMachine, onSetMachineAgentAttach, onSetMachineCommandSandbox, onSetMachineOwner, onCreateSandbox } = calls;
  const close = () => setFlow(null);
  const dialog = (): ReactNode => {
    if (flow === null) return null;
    if (!('machineId' in flow)) {
      if (flow.kind === 'add') return <AddComputer machines={calls.machines} teamAllowed={calls.machineViewer?.accountRole !== 'member'} mine={mine} onAdded={onAdded} onClose={close} />;
      if (flow.kind === 'create') return <CreateDialog teamImage={calls.cloudImageDefault?.image ?? null} onClose={close} act={(selection) => run('create', 'Create a cloud machine', () => onCreateSandbox(selection), 'The new cloud machine is starting.')} />;
      return <DefaultImageDialog onClose={close} act={(selection) => run('default-image', 'Pin the image', () => onSetCloudImageDefault(selection), 'New cloud machines use the image you pinned.')} />;
    }
    const machine = calls.machines.find(({ id }) => id === flow.machineId);
    if (!machine) return null;
    const { id, label } = machine;
    const runs = runsOf(id);
    const operation = calls.cloudImages.find(({ machineId }) => machineId === id)?.operation ?? null;
    const shared = { machine, runs, onClose: close };
    switch (flow.kind) {
      case 'stop': return <StopDialog {...shared} act={() => run(id, `Stop ${label}`, () => onControlMachine('sleep', id), `${label} is stopped.`)} />;
      case 'destroy': return <GoneDialog {...shared} act={() => machine.kind === 'sandbox' ? run(id, `Destroy ${label}`, () => onDestroyMachine(id), `${label} is destroyed.`) : run(id, `Remove ${label}`, () => onRemoveMachine(id), `${label} is removed.`)} />;
      case 'image': return <ImageDialog {...shared} act={(selection) => run(id, 'Change its image', () => onChangeCloudImage(id, selection), `${label} is changing to the new image.`)} />;
      case 'notes': return <NotesDialog machine={machine} onClose={close} act={(notes) => run(id, 'Save its notes', () => onUpdateMachine(id, notes), `Notes on ${label} are saved.`, () => onUpdateMachine(id, machine.notes))} />;
      case 'give': return <GiveDialog machine={machine} people={calls.machinePeople} viewerId={calls.machineViewer?.principalId ?? null} onClose={close}
        act={(owner, name) => run(id, `Give ${label}`, () => onSetMachineOwner(id, owner), `${label} belongs to ${name}.`, () => onSetMachineOwner(id, machine.owner ?? null))} />;
      case 'sandbox': return <SandboxDialog machine={machine} now={flow.now} mac={flow.mac} onClose={close} act={(setting) => run(id, 'Change its sandbox', () => onSetMachineCommandSandbox(id, setting), `${label}’s command sandbox is ${SANDBOX_SETTING[setting].toLowerCase()}.`)} />;
      default: {
        if (operation === null) return null;
        if (flow.kind === 'other') return <OtherImageDialog {...shared} act={(selection, lose) => run(id, 'Change its image', () => onChangeCloudImage(id, selection, operation.id, lose), `${label} is changing to the image you chose.`)} />;
        return flow.kind === 'back'
          ? <ActionDialog id="image-back" title={`Go back to ${label}’s old image?`} label="Go back to the old image" onClose={close} act={() => run(id, 'Go back to the old image', () => onRecoverCloudImage(id, operation.id, true), `${label} is going back to its old image.`)}>
            <Summary rows={[['Its disk', 'Kept as it is'], ['Its workspaces', 'They carry on where they are, with their unsaved work']]} /><WorkspacesOn runs={runs} />
          </ActionDialog>
          : <ActionDialog id="image-continue" title={`Continue ${label}’s image change?`} label="Save workspaces and continue" onClose={close} act={() => run(id, 'Continue the change', () => onRecoverCloudImage(id, operation.id, false), `${label} is continuing its change.`)}>
            {NEW_DISK}<WorkspacesOn runs={runs} />
          </ActionDialog>;
      }
    }
  };
  const unsaved = (): ReactNode => {
    if (discard === null) return null;
    const { confirmation } = discard;
    const id = confirmation.machineId;
    const name = calls.machines.find((machine) => machine.id === id)?.label ?? id;
    const drop = () => setDiscard((now) => now === discard ? null : now);
    return <UnsavedDialog discard={discard} name={name} onClose={drop}
      nameOf={(workspace) => { const known = runsOf(id).find((entry) => entry.projectId === workspace.projectId && (entry.workspaceId ?? entry.projectId) === workspace.workspaceId); return known ? `${known.name}, ${known.project}` : `${workspace.workspaceId}, ${workspace.projectId}`; }}
      act={async () => {
        const refusal = confirmation.action === 'destroy' ? await run(id, `Destroy ${name}`, () => onDestroyMachine(id, confirmation), `${name} is destroyed.`)
          : await run(id, `Stop ${name}`, () => onControlMachine('sleep', id, confirmation), `${name} is stopped.`);
        if (refusal === null) drop();
        return refusal;
      }} />;
  };
  return {
    open: setFlow, busy: (machineId) => pending.has(machineId), dialogs: dialog() ?? unsaved(),
    start: (machine) => void run(machine.id, `Start ${machine.label}`, () => onControlMachine('resume', machine.id), `${machine.label} is starting on a fresh disk.`),
    attach: (machine) => {
      const on = machine.agentsMayAttach === false;
      void run(machine.id, 'Save who can choose it', () => onSetMachineAgentAttach(machine.id, on), `Agents ${on ? 'can' : 'can’t'} choose ${machine.label}.`, () => onSetMachineAgentAttach(machine.id, !on));
    },
  };
}
