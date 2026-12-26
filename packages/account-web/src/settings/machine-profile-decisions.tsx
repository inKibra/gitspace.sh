// Per-machine decisions on machine profiles (approvals map §4i, F2). A personal machine's owner approves each profile
// version on it, with their passkey, or declines it; an Owner or Admin declines on any machine and allows a declined
// profile on a team machine again, whose approval is otherwise the team's. A machine is ready for a profile, and
// placement takes it, only while the version is approved there. A machine's panel on Settings › Machines lists its
// profiles (`ProfilesOnMachine`), and the Machines page every decision; Settings › Machine profiles and a project's
// Environment show each machine's state with `ProfileOnMachine`.
import { Button } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import {
  MACHINE_DECLINE_REASON_MAX, machineDecisionRefusal, profileStateOn,
  type MachineProfile, type MachineProfileDecision, type MachineProfileReadiness, type MachineProfilesView, type ProfileApprovalState, type ProfileDecider, type ProfileMachine,
} from '@gitspace/protocol-environment';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { glyph } from '../glyph.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { SETTINGS_ITEM_PARAM, settingsUrl } from '../routes.js';
import { useViewer } from '../SynchronizationProvider.js';
import { useConfirmedChange } from './team-flows.js';
import { PanelSection } from './list.js';
import { Field, FlowDialog, FlowError, FlowSuccess, Hint, Pill, Row, Rows, Section, Summary, refusalOf } from './team-kit.js';

/** A machine as the decisions show it: its id, owner (null: the team's) and label. */
export interface DecisionMachine extends ProfileMachine { readonly label: string }
type Decision = MachineProfileDecision['decision'];

/** A machine's line for one profile: ready, missing what, checking, or never checked. */
export function readinessText(readiness: MachineProfileReadiness | undefined): string {
  if (!readiness) return 'Not checked';
  if (readiness.state === 'ready') return 'Ready';
  if (readiness.state === 'running') return 'Checking…';
  return `Missing ${readiness.missing.join(', ')}`;
}

/** The panel of the viewer's own `machineId` on You › Machines, opening their decision on `profileId` there (a
 * `profile-machine` Needs-you row's link). */
export function profileDecisionUrl(machineId: string, profileId: string, decision: Decision): URL {
  const url = settingsUrl('my-machines');
  url.searchParams.set(SETTINGS_ITEM_PARAM, machineId);
  url.hash = new URLSearchParams({ machine: machineId, profile: profileId, decision }).toString();
  return url;
}

/** Where `profile`'s current version stands on `machine` (`profileStateOn`), and the machine's latest decision on it. */
export function profileOnMachine(view: MachineProfilesView, machine: ProfileMachine, profile: MachineProfile): { state: ProfileApprovalState; decision: MachineProfileDecision | null } {
  const hash = profile.versions[0]?.hash;
  const decision = view.decisions.find((entry) => entry.machineId === machine.id && entry.profileId === profile.id) ?? null;
  if (hash === undefined) return { state: 'needs-approval', decision };
  const team = view.teamApprovals.find((approval) => approval.profileId === profile.id) ?? null;
  return { state: profileStateOn(machine, { id: profile.id, hash }, view.decisions, team), decision };
}

/** Why a machine is or isn't approved for a profile, in a line: who declined it and why, or whose approval it waits for. */
export function profileStateText(state: ProfileApprovalState, decision: MachineProfileDecision | null, machine: ProfileMachine, nameOf: (principalId: string) => string): string {
  if (state === 'declined' && decision?.decision === 'declined') return `Declined by ${nameOf(decision.by)}: ${decision.reason}`;
  if (state === 'approved') return machine.owner === null ? 'Approved for team machines' : `Approved by ${nameOf(machine.owner)}`;
  return machine.owner === null ? 'Waits for an Owner or Admin to approve it for team machines' : `Waits for ${nameOf(machine.owner)} to approve it here`;
}

const TONE: Readonly<Record<ProfileApprovalState, 'blue' | 'amber' | 'gray'>> = { approved: 'blue', 'needs-approval': 'amber', declined: 'gray' };
const LABEL: Readonly<Record<ProfileApprovalState, string>> = { approved: 'Approved', 'needs-approval': 'Needs approval', declined: 'Declined' };

/** One profile on one machine: its state, why, and the viewer's Approve (Allow again on a team machine) and Decline.
 * `opens`: the decision to open at once, from a Needs-you row's link. */
export function ProfileOnMachine({ view, machine, profile, viewer, nameOf, onSaved, opens = null }: {
  view: MachineProfilesView; machine: DecisionMachine; profile: MachineProfile; viewer: ProfileDecider | null; nameOf(principalId: string): string; onSaved(view: MachineProfilesView): void; opens?: Decision | null;
}) {
  const { state, decision } = profileOnMachine(view, machine, profile);
  const [flow, setFlow] = useState<Decision | null>(opens);
  // On a team machine an approval only lifts a decline: the version's approval there is the team's.
  const approves = viewer !== null && state !== 'approved' && (machine.owner !== null || state === 'declined') && machineDecisionRefusal(viewer, machine, 'approved') === null;
  const declines = viewer !== null && state !== 'declined' && machineDecisionRefusal(viewer, machine, 'declined') === null;
  return <span data-profile-state={`${machine.id}:${profile.id}`} data-state={state} className="inline-flex flex-wrap items-center gap-2 text-caption">
    <Pill tone={TONE[state]}>{LABEL[state]}</Pill>
    <span className="text-muted-foreground">{profileStateText(state, decision, machine, nameOf)}</span>
    {approves ? <Button variant="secondary" size="compact" onClick={() => setFlow('approved')}>{machine.owner === null ? 'Allow again' : 'Approve'}</Button> : null}
    {declines ? <Button variant="ghost" size="compact" onClick={() => setFlow('declined')}>Decline</Button> : null}
    {flow ? <ProfileDecisionFlow machine={machine} profile={profile} decision={flow} onSaved={onSaved} onClose={() => setFlow(null)} /> : null}
  </span>;
}

/** Approves `profile`'s current version on `machine` with a passkey, or declines it with a reason. */
function ProfileDecisionFlow({ machine, profile, decision, onSaved, onClose }: { machine: DecisionMachine; profile: MachineProfile; decision: Decision; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  const version = profile.versions[0]!;
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const approval = { machineId: machine.id, profileId: profile.id, hash: version.hash, decision: 'approved' as const };
  const approve = useConfirmedChange(done || decision !== 'approved' ? null : procedureStepUp('machine.profiles.machineDecision', approval)?.action ?? null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).machine.profiles.machineDecision(approval);
    if (result.status === 'error') return refusalOf(result.error, `Approve ${profile.name} on ${machine.label}`);
    onSaved(result.value);
    setDone(true);
    return null;
  });
  const decline = async (): Promise<void> => {
    const trimmed = reason.trim();
    if (!trimmed) { setError('Say why, in a line, so the project’s Leads know (e.g. “not on my Mac”).'); return; }
    if (trimmed.length > MACHINE_DECLINE_REASON_MAX) { setError(`At most ${MACHINE_DECLINE_REASON_MAX} characters.`); return; }
    setBusy(true);
    const result = await rpcClient.machine.profiles.machineDecision({ machineId: machine.id, profileId: profile.id, hash: version.hash, decision: 'declined', reason: trimmed });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, `Decline ${profile.name} on ${machine.label}`)); return; }
    onSaved(result.value);
    setDone(true);
  };
  const lifts = machine.owner === null;
  const title = decision === 'declined' ? `Decline ${profile.name} on ${machine.label}` : lifts ? `Allow ${profile.name} on ${machine.label} again` : `Approve ${profile.name} on ${machine.label}`;
  return <FlowDialog id={decision === 'declined' ? 'machine-profile-decline-on-machine' : 'machine-profile-approve-on-machine'} wide={decision === 'approved'} title={title} done={done} onClose={onClose}
    description={done ? undefined : decision === 'declined'
      ? `${profile.name}’s checks and setup never run on ${machine.label}, and placement never takes it for work that needs ${profile.name}, until it is allowed again. A later version stays declined.`
      : lifts ? `${machine.label} follows the version approved for team machines again.` : `You approve version ${version.n} for ${machine.label} only. A new version asks you again.`}
    footer={done ? <Button variant="primary" onClick={onClose}>Done</Button> : decision === 'declined' ? <>
      <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void decline()}>Decline</Button>
    </> : <>
      <Button variant="ghost" disabled={approve.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={approve.busy} disabled={approve.busy || !approve.ready} onClick={approve.confirm}>{lifts ? 'Allow with passkey' : 'Approve with passkey'}</Button>
    </>}>
    {done ? <FlowSuccess title={decision === 'declined' ? `${profile.name} declined on ${machine.label}` : `${profile.name} version ${version.n} is approved on ${machine.label}`}>
      {decision === 'declined' ? 'Placement sends work that needs it elsewhere. Anyone allowed may approve it here again.' : 'Its checks and setup run there when a workspace next needs them.'}
    </FlowSuccess> : decision === 'declined' ? <>
      <Field label="Why" value={reason} onChange={(value) => { setReason(value); setError(null); }} placeholder={machine.owner === null ? 'no Xcode on this Linux runner' : 'not on my Mac'} />
      {error ? <FlowError>{error}</FlowError> : null}
    </> : <>
      <Summary rows={[['Machine', machine.label], ['Profile', profile.summary ? `${profile.name} · ${profile.summary}` : profile.name], ['Version', <span key="v" className="font-mono">{`${version.n} · ${version.hash}`}</span>]]} />
      <div className="flex flex-col gap-1">
        <span className="text-caption font-medium text-foreground">Checks</span>
        <ul className="flex flex-col gap-1">{version.checks.map((check) => <li key={check.label} className="text-caption"><span className="font-medium">{check.label}</span>: <code className="font-mono">{check.command}</code></li>)}</ul>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-caption font-medium text-foreground">Setup</span>
        {version.setup.trim() ? <pre className="overflow-x-auto rounded-lg bg-muted px-3 py-2 font-mono text-caption">{version.setup}</pre> : <Hint>None.</Hint>}
      </div>
      {approve.prompt}
      {approve.error ? <FlowError>{approve.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

/** The decision a Needs-you row's link opens: `#machine=…&profile=…&decision=…` on You › Machines. */
function linkedDecision(): { machine: string; profile: string; decision: Decision } | null {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const [machine, profile, decision] = [params.get('machine'), params.get('profile'), params.get('decision')];
  return machine && profile && (decision === 'approved' || decision === 'declined') ? { machine, profile, decision } : null;
}

/** The library's profiles with every machine's decisions, and the names of the people in them; `view` null until read. */
function useProfiles(): { view: MachineProfilesView | null; setView(view: MachineProfilesView): void; nameOf(principalId: string): string; error: string | null } {
  const viewer = useViewer();
  const [view, setView] = useState<MachineProfilesView | null>(null);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void (async () => {
      const [profiles, people] = await Promise.all([rpcClient.machine.profiles.list({}), rpcClient.people.list({})]);
      if (profiles.status === 'error') { setError(refusalOf(profiles.error, 'Read the machine profiles')); return; }
      setView(profiles.value);
      if (people.status === 'ok') setNames(new Map(people.value.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId])));
    })();
  }, []);
  return { view, setView, nameOf: (principalId) => principalId === viewer?.principalId ? 'you' : names.get(principalId) ?? principalId, error };
}

/** Every machine profile on one machine, in its panel: whether it may run its checks and setup there, what the checks
 * last said, and the viewer's decision. Nothing while the team has no profile. */
export function ProfilesOnMachine({ machine }: { machine: DecisionMachine }) {
  const viewer = useViewer();
  const { view, setView, nameOf, error } = useProfiles();
  const [linked] = useState(linkedDecision);
  if (error) return <PanelSection title="Machine profiles"><FlowError>{error}</FlowError></PanelSection>;
  if (view === null || view.profiles.length === 0) return null;
  const approver = machine.owner === null ? null : nameOf(machine.owner);
  return <PanelSection title="Machine profiles">
    <ul className="flex flex-col gap-2.5">{view.profiles.map((profile) => <li key={profile.id} className="flex flex-col items-start gap-1">
      <span className="flex flex-wrap items-baseline gap-2">{profile.name}<span className="text-caption text-muted-foreground">{readinessText(view.readiness.find((entry) => entry.machineId === machine.id && entry.profileId === profile.id && entry.versionHash === profile.versions[0]?.hash))}</span></span>
      <ProfileOnMachine view={view} machine={machine} profile={profile} viewer={viewer} nameOf={nameOf} onSaved={setView} opens={linked?.machine === machine.id && linked.profile === profile.id ? linked.decision : null} />
    </li>)}</ul>
    <Hint>What a machine needs for a kind of work. {approver === null ? 'A team machine runs the version approved for the team.' : approver === 'you' ? 'You approve each version before it runs here.' : `${approver} approves each version before it runs here.`}</Hint>
  </PanelSection>;
}

/** Every machine profile decision, on the Machines page: those waiting for the viewer on their own machines, then, for
 * Owners and Admins, each profile on the team's machines and on everyone else's, where they decline. */
export function MachineProfileDecisions() {
  const viewer = useViewer();
  const { view, setView, nameOf, error } = useProfiles();
  const [machines, setMachines] = useState<readonly DecisionMachine[]>([]);
  useEffect(() => {
    void rpcClient.machines({}).then((fleet) => { if (fleet.status === 'ok') setMachines(fleet.value.map((machine) => ({ id: machine.id, label: machine.label, owner: machine.owner ?? null }))); });
  }, []);
  const staff = viewer !== null && viewer.accountRole !== 'member';
  const mine = machines.filter((machine) => machine.owner !== null && machine.owner === viewer?.principalId);
  const team = staff ? machines.filter((machine) => machine.owner === null) : [];
  const everyone = staff ? machines.filter((machine) => machine.owner !== null && machine.owner !== viewer?.principalId) : [];
  const profiles = view?.profiles ?? [];
  // Every profile still waiting for the viewer, and those declined, which they may approve again.
  const waiting = view ? mine.flatMap((machine) => profiles.filter((profile) => profileOnMachine(view, machine, profile).state !== 'approved').map((profile) => ({ machine, profile }))) : [];
  const row = (machine: DecisionMachine, profile: MachineProfile, index: number) => view && viewer ? <Row key={`${machine.id}:${profile.id}`} index={index}
    title={<span className="inline-flex flex-wrap items-center gap-2">{profile.name}<Pill>Version {profile.versions[0]?.n ?? 0}</Pill><span className="text-muted-foreground">on {machine.label}</span></span>}
    description={<ProfileOnMachine view={view} machine={machine} profile={profile} viewer={viewer} nameOf={nameOf} onSaved={setView} />} /> : null;
  const every = (label: string, list: readonly DecisionMachine[]) => list.length && profiles.length ? <>
    <span className="text-caption font-medium text-foreground">{label}</span>
    <Rows label={label}>{list.flatMap((machine) => profiles.map((profile) => ({ machine, profile }))).map(({ machine, profile }, index) => row(machine, profile, index))}</Rows>
  </> : null;
  return <Section title="Machine profiles on machines" scope="Team"
    description="A personal machine runs a profile’s checks and setup only for the version its owner approved there, with their passkey; a team machine for the version approved for team machines. A declined profile never runs on that machine and placement skips it, through later versions, until someone allowed approves it there again. Owners and Admins may decline on any machine.">
    {error ? <FlowError>{error}</FlowError> : null}
    {view === null ? error ? null : <Hint>Loading machine profiles…</Hint> : <>
      <span className="text-caption font-medium text-foreground">Waiting for your decision</span>
      {waiting.length ? <Rows label="Waiting for your decision">{waiting.map(({ machine, profile }, index) => row(machine, profile, index))}</Rows>
        : <Hint>{mine.length ? 'Every profile is approved on your machines.' : 'You have no machine of your own.'}</Hint>}
      {every('Team machines', team)}
      {every('Everyone', everyone)}
    </>}
  </Section>;
}
