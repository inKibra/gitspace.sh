// Project settings › Environment › Machine profiles: the library profiles the current revision names, with each
// machine's readiness for its current version, and the picker that saves (or, for a member without Project settings,
// proposes) a revision naming other profiles. Run setup and Run checks run the profile's setup or checks in the
// project's base space on that machine, through today's lifecycle runs and hash approvals.
import { Button } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import type { MachineProfile, MachineProfileReadiness, MachineProfilesView } from '@gitspace/protocol-environment';
import type { EnvironmentRevision, EnvironmentRevisionsView } from '@gitspace/protocol/environment-revisions';
import { rpcClient } from '../rpc-client.js';
import { ChipPicker, Field, FlowDialog, FlowError, FlowSuccess, Hint, Pill, Row, Rows, Section, refusalOf } from '../settings/team-kit.js';
import type { EnvironmentAccess } from './ProjectEnvironment.js';

/** A machine's line for one profile: ready, missing what, checking, or never checked. */
export function readinessText(readiness: MachineProfileReadiness | undefined): string {
  if (!readiness) return 'Not checked';
  if (readiness.state === 'ready') return 'Ready';
  if (readiness.state === 'running') return 'Checking…';
  return `Missing ${readiness.missing.join(', ')}`;
}

export function ProjectProfiles({ projectId, projectName, current, access, onSaved }: {
  projectId: string; projectName: string; current: EnvironmentRevision; access: EnvironmentAccess; onSaved(view: EnvironmentRevisionsView): void;
}) {
  const [library, setLibrary] = useState<MachineProfilesView | null>(null);
  const [machines, setMachines] = useState<ReadonlyArray<{ id: string; label: string; state: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [ran, setRan] = useState<string | null>(null);
  const load = async (): Promise<void> => {
    const [profiles, fleet] = await Promise.all([rpcClient.machine.profiles.list({}), rpcClient.machines({})]);
    if (profiles.status === 'error') { setError(refusalOf(profiles.error, 'Read the machine profiles')); return; }
    setLibrary(profiles.value);
    if (fleet.status === 'ok') setMachines(fleet.value.map(({ id, label, state }) => ({ id, label, state })));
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
    description="What a machine needs for this project's work, from the team's library. Their checks and setup scripts replace the repository's: a workspace runs each profile's checks when a machine attaches, and placement prefers machines whose checks of the current version passed. Setup runs only once its content is approved, as today."
    actions={access === 'read' ? undefined : <Button variant="secondary" size="compact" disabled={library === null} onClick={() => setPicking(true)}>{access === 'save' ? 'Edit profiles' : 'Propose profiles'}</Button>}>
    {error ? <FlowError>{error}</FlowError> : null}
    {ran ? <Hint>{ran}</Hint> : null}
    {library === null ? error ? null : <Hint>Loading machine profiles…</Hint>
      : named.length === 0 ? <Hint>This revision names no machine profile, so workspaces run no checks or setup scripts from the repository.</Hint>
        : <Rows label="Machine profiles">{named.map((id, index) => {
          const profile = library.profiles.find((entry) => entry.id === id);
          const version = profile?.versions[0];
          const readiness = library.readiness.filter((entry) => entry.profileId === id && entry.versionHash === version?.hash);
          const ready = readiness.filter((entry) => entry.state === 'ready').map((entry) => machines.find((machine) => machine.id === entry.machineId)?.label ?? entry.machineId);
          return <Row key={id} index={index}
            title={<span data-profile={id} className="flex flex-wrap items-center gap-2">{profile?.name ?? id}{version ? <Pill>Version {version.n}</Pill> : <Pill tone="amber">Not in the library</Pill>}</span>}
            description={profile ? `${profile.summary ? `${profile.summary} · ` : ''}${ready.length ? `Ready on ${ready.join(', ')}` : 'No machine is ready'}` : 'The library has no profile with this id; workspaces run nothing for it.'}
            extra={profile && machines.length ? <ul aria-label={`${profile.name} on each machine`} className="flex flex-col gap-1.5">{machines.map((machine) => {
              const entry = readiness.find((item) => item.machineId === machine.id);
              return <li key={machine.id} data-machine={machine.id} className="flex flex-wrap items-center gap-2 text-caption">
                <span className="font-medium text-foreground">{machine.label}</span>
                <Pill tone={entry?.state === 'ready' ? 'blue' : entry?.state === 'missing' ? 'amber' : 'gray'}>{readinessText(entry)}</Pill>
                {entry?.state !== 'ready' && machine.state === 'online' ? <>
                  <Button variant="ghost" size="compact" onClick={() => void run(machine.id, machine.label, 'setup')}>Run setup</Button>
                  <Button variant="ghost" size="compact" onClick={() => void run(machine.id, machine.label, 'checks')}>Run checks</Button>
                </> : null}
              </li>;
            })}</ul> : undefined} />;
        })}</Rows>}
    {picking && library ? <PickProfilesDialog projectId={projectId} projectName={projectName} current={current} library={library.profiles} propose={access === 'propose'}
      onSaved={onSaved} onClose={() => setPicking(false)} /> : null}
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
