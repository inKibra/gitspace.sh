// Project settings › Environment › Machine profiles: the library profiles the current revision names, with each
// machine's readiness for its current version and whether that version is approved there (for team machines, by the
// machine's owner, or declined there, and by whom and why), its open proposals and latest decision, and the picker
// that saves (or, for a member without Project settings, proposes) a revision naming other profiles. A Lead who can't
// save the team's library (not an Owner or Admin) proposes a profile, or a version of a listed one, to it here. Run
// setup and Run checks run the profile's setup or checks in the project's base space on that machine, through today's
// lifecycle runs; a machine claims them only for a version approved there, so they are offered only there.
import { Button } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import type { MachineProfile, MachineProfileReadiness, MachineProfilesView, ProfileProposalView } from '@gitspace/protocol-environment';
import type { EnvironmentRevision, EnvironmentRevisionsView } from '@gitspace/protocol/environment-revisions';
import { rpcClient } from '../rpc-client.js';
import { profileOnMachine, profileStateText, type DecisionMachine } from '../settings/machine-profile-decisions.js';
import { ProfileEditor } from '../settings/machine-profiles.js';
import { ChipPicker, Field, FlowDialog, FlowError, FlowSuccess, Hint, Pill, Row, Rows, Section, refusalOf } from '../settings/team-kit.js';
import type { EnvironmentAccess } from './ProjectEnvironment.js';

/** A machine's line for one profile: ready, missing what, checking, or never checked. */
export function readinessText(readiness: MachineProfileReadiness | undefined): string {
  if (!readiness) return 'Not checked';
  if (readiness.state === 'ready') return 'Ready';
  if (readiness.state === 'running') return 'Checking…';
  return `Missing ${readiness.missing.join(', ')}`;
}

/** A profile's proposals in a line: how many wait for an Owner or Admin, and the latest decision; null with none.
 * `proposals` are newest first, as the library lists them. */
function proposalLine(proposals: readonly ProfileProposalView[]): string | null {
  const waiting = proposals.filter((proposal) => proposal.status === 'open').length;
  const decided = proposals.find((proposal) => proposal.status !== 'open');
  const parts = [
    waiting === 0 ? null : waiting === 1 ? '1 proposed version waits for approval' : `${waiting} proposed versions wait for approval`,
    decided?.status === 'approved' ? 'Latest proposal approved' : decided?.status === 'declined' ? `Latest proposal declined: ${decided.reason}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** `proposesLibrary`: the viewer leads this project but can't save the team's library, so they propose profiles and
 * versions to it. */
export function ProjectProfiles({ projectId, projectName, current, access, proposesLibrary, onSaved }: {
  projectId: string; projectName: string; current: EnvironmentRevision; access: EnvironmentAccess; proposesLibrary: boolean; onSaved(view: EnvironmentRevisionsView): void;
}) {
  const [library, setLibrary] = useState<MachineProfilesView | null>(null);
  const [machines, setMachines] = useState<ReadonlyArray<DecisionMachine & { state: string }>>([]);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  // The library profile a proposal is for: a new one (null), or a new version of a listed one.
  const [proposing, setProposing] = useState<{ profile: MachineProfile | null } | null>(null);
  const [ran, setRan] = useState<string | null>(null);
  const load = async (): Promise<void> => {
    const [profiles, fleet, people] = await Promise.all([rpcClient.machine.profiles.list({}), rpcClient.machines({}), rpcClient.people.list({})]);
    if (profiles.status === 'error') { setError(refusalOf(profiles.error, 'Read the machine profiles')); return; }
    setLibrary(profiles.value);
    if (fleet.status === 'ok') setMachines(fleet.value.map(({ id, label, state, owner }) => ({ id, label, state, owner: owner ?? null })));
    if (people.status === 'ok') setNames(new Map(people.value.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId])));
    setError(null);
  };
  useEffect(() => { void load(); }, [projectId]);
  const run = async (machineId: string, label: string, what: 'setup' | 'checks'): Promise<void> => {
    setRan(null);
    const result = what === 'setup'
      ? await rpcClient.environment.runPhase({ spaceId: projectId, machineId, runId: crypto.randomUUID(), phase: 'machine/prepare', rerun: true })
      : await rpcClient.environment.runChecks({ spaceId: projectId, machineId, runId: crypto.randomUUID() });
    if (result.status === 'error') { setError(refusalOf(result.error, what === 'setup' ? `Run setup on ${label}` : `Run checks on ${label}`)); return; }
    setError(null);
    setRan(what === 'setup' ? `Setup is running on ${label}; run the checks when it finishes to update readiness.` : `Checks are running on ${label}; readiness updates when they finish.`);
    void load();
  };
  const named = current.snapshot.profiles;
  return <Section title="Machine profiles" readOnly={access === 'read' ? `Only members of ${projectName} propose changes; its Leads and the team’s Owners and Admins save them.` : null}
    description="What a machine needs for this project's work, from the team's library. Their checks and setup scripts replace the repository's: a workspace runs each profile's checks when a machine attaches, and placement prefers machines whose checks of the current version passed where it is approved. A team machine runs a profile's checks and setup only for the version approved for team machines in Team › Machine profiles; a personal machine only for the version its owner approved in You › Machines; no machine runs a profile declined there."
    actions={access === 'read' && !proposesLibrary ? undefined : <>
      {proposesLibrary ? <Button variant="secondary" size="compact" disabled={library === null} onClick={() => setProposing({ profile: null })}>Propose a profile</Button> : null}
      {access === 'read' ? null : <Button variant="secondary" size="compact" disabled={library === null} onClick={() => setPicking(true)}>{access === 'save' ? 'Edit profiles' : 'Propose profiles'}</Button>}
    </>}>
    {error ? <FlowError>{error}</FlowError> : null}
    {ran ? <Hint>{ran}</Hint> : null}
    {library === null ? error ? null : <Hint>Loading machine profiles…</Hint>
      : named.length === 0 ? <Hint>This revision names no machine profile, so workspaces run no checks or setup scripts from the repository.</Hint>
        : <Rows label="Machine profiles">{named.map((id, index) => {
          const profile = library.profiles.find((entry) => entry.id === id);
          const version = profile?.versions[0];
          const readiness = library.readiness.filter((entry) => entry.profileId === id && entry.versionHash === version?.hash);
          // Ready: its checks of the current version passed there, and the version is approved there.
          const ready = profile ? readiness.filter((entry) => entry.state === 'ready').flatMap((entry) => {
            const machine = machines.find((item) => item.id === entry.machineId);
            return machine && profileOnMachine(library, machine, profile).state === 'approved' ? [machine.label] : [];
          }) : [];
          return <Row key={id} index={index}
            title={<span data-profile={id} className="flex flex-wrap items-center gap-2">{profile?.name ?? id}{version ? <Pill>Version {version.n}</Pill> : <Pill tone="amber">Not in the library</Pill>}
              {version ? library.teamApprovals.some((approval) => approval.profileId === id && approval.hash === version.hash) ? <Pill tone="blue">Approved for team machines</Pill> : <Pill tone="amber">Not approved for team machines</Pill> : null}</span>}
            description={profile ? [
              profile.summary || null, ready.length ? `Ready on ${ready.join(', ')}` : 'No machine is ready',
              proposalLine(library.proposals.filter((proposal) => proposal.input.profileId === id)),
            ].filter(Boolean).join(' · ') : 'The library has no profile with this id; workspaces run nothing for it.'}
            extra={profile && machines.length ? <ul aria-label={`${profile.name} on each machine`} className="flex flex-col gap-1.5">{machines.map((machine) => {
              const entry = readiness.find((item) => item.machineId === machine.id);
              const { state, decision } = profileOnMachine(library, machine, profile);
              return <li key={machine.id} data-machine={machine.id} data-state={state} className="flex flex-wrap items-center gap-2 text-caption">
                <span className="font-medium text-foreground">{machine.label}</span>
                <Pill tone={state !== 'approved' ? 'gray' : entry?.state === 'ready' ? 'blue' : entry?.state === 'missing' ? 'amber' : 'gray'}>{state === 'approved' ? readinessText(entry) : state === 'declined' ? 'Declined' : 'Not approved'}</Pill>
                {state === 'approved' ? null : <span className="text-muted-foreground">{profileStateText(state, decision, machine, (principalId) => names.get(principalId) ?? principalId)}</span>}
                {state === 'approved' && entry?.state !== 'ready' && machine.state === 'online' ? <>
                  <Button variant="ghost" size="compact" onClick={() => void run(machine.id, machine.label, 'setup')}>Run setup</Button>
                  <Button variant="ghost" size="compact" onClick={() => void run(machine.id, machine.label, 'checks')}>Run checks</Button>
                </> : null}
              </li>;
            })}</ul> : undefined}>
            {profile && proposesLibrary ? <Button variant="ghost" size="compact" onClick={() => setProposing({ profile })}>Propose a version</Button> : null}
          </Row>;
        })}</Rows>}
    {picking && library ? <PickProfilesDialog projectId={projectId} projectName={projectName} current={current} library={library.profiles} propose={access === 'propose'}
      onSaved={onSaved} onClose={() => setPicking(false)} /> : null}
    {proposing ? <ProfileEditor profile={proposing.profile} propose onSaved={setLibrary} onClose={() => { setProposing(null); void load(); }} /> : null}
  </Section>;
}

function PickProfilesDialog({ projectId, projectName, current, library, propose, onSaved, onClose }: {
  projectId: string; projectName: string; current: EnvironmentRevision; library: readonly MachineProfile[]; propose: boolean; onSaved(view: EnvironmentRevisionsView): void; onClose(): void;
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(current.snapshot.profiles));
  const [summary, setSummary] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<number | null>(null);
  const verb = propose ? 'Propose' : 'Save';
  // Kept in the revision's order; a newly picked profile goes last. An id the library lacks stays unless unpicked.
  const profiles = [...current.snapshot.profiles.filter((id) => picked.has(id)), ...library.map((profile) => profile.id).filter((id) => picked.has(id) && !current.snapshot.profiles.includes(id))];
  const submit = async (): Promise<void> => {
    if (!summary.trim()) { setError('Say what changed, in a line: it heads the revision in the history.'); return; }
    setBusy(true);
    const snapshot = { ...current.snapshot, profiles };
    const result = propose
      ? await rpcClient.environment.revisions.propose({ projectId, snapshot, summary: summary.trim() })
      : await rpcClient.environment.revisions.save({ projectId, expected: current.n, snapshot, summary: summary.trim() });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, `${verb} the revision`)); return; }
    onSaved(result.value);
    setMade(result.value.revisions[0]?.n ?? null);
  };
  const options = [...library.map((profile) => ({ id: profile.id, label: profile.name })), ...current.snapshot.profiles.filter((id) => !library.some((profile) => profile.id === id)).map((id) => ({ id, label: `${id} (not in the library)` }))];
  return <FlowDialog id="pick-machine-profiles" title={`Machine profiles for ${projectName}`} done={made !== null} onClose={onClose}
    description={made !== null ? undefined : propose ? `A proposal: it goes to the Needs you of the project’s Leads and the team’s Owners and Admins, and one of them approves it in Environment. Revision ${current.n} stays current until then.` : `Saving makes the next revision current; revision ${current.n} stays in the history.`}
    footer={made !== null ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void submit()}>{verb}</Button>
    </>}>
    {made !== null ? <FlowSuccess title={propose ? `Proposed as revision ${made}` : `Revision ${made} is current`}>{propose ? 'It’s listed under Proposals until a Lead, Owner or Admin approves or declines it.' : 'Workspaces run these profiles’ checks and setup from now on.'}</FlowSuccess> : <>
      {options.length ? <ChipPicker label="Profiles this project's work needs" options={options} picked={picked} onChange={(next) => { setPicked(next); setError(null); }} />
        : <Hint>The team's library has no machine profile yet. An Owner or Admin adds them in Settings › Machine profiles.</Hint>}
      <Field label="What changed" value={summary} onChange={(value) => { setSummary(value); setError(null); }} placeholder="Needs the iOS profile" />
      {error ? <FlowError>{error}</FlowError> : null}
    </>}
  </FlowDialog>;
}
