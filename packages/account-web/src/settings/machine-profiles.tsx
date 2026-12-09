// Settings › Machine profiles: the team's library of what a machine needs for a kind of work. Each profile is a
// numbered series of versions of checks (a command that exits 0, and how to install what it looks for), a setup
// script and a teardown script. Everyone reads the library, each machine's readiness and the proposals. Owners and
// Admins create profiles, save new versions (which approves them for team machines, with a passkey), remove them and
// decide proposals; a project's Lead proposes profiles and versions. A team machine runs a profile's checks and setup
// only for the version approved for team machines, a personal machine only for the version its owner approved there,
// and no machine a profile declined there; each profile shows each machine's state. A project's Environment revision
// names the profiles its work needs.
import { Button } from '@gitspace/ui';
import { Fingerprint01, Plus, Trash01 } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import { machineProfileHash, profileProposalStale, type MachineProfile, type MachineProfilesView, type MachineProfileVersion, type ProfileCheck, type ProfileDecider, type ProfileProposalView } from '@gitspace/protocol-environment';
import { DEFAULT_PROJECT_ROLES, procedureStepUp, whyAccount } from '@gitspace/protocol/teams';
import { readinessText } from '../environment/ProjectProfiles.js';
import { glyph } from '../glyph.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { useAccountDirectorySnapshot, useViewer } from '../SynchronizationProvider.js';
import { useConfirmedChange } from './team-flows.js';
import { ProfileOnMachine, profileOnMachine, type DecisionMachine } from './machine-profile-decisions.js';
import { Act, Field, FlowDialog, FlowError, FlowSuccess, Hint, Note, Pill, Row, Rows, Section, Summary, refusalOf } from './team-kit.js';

type Dialog =
  | { kind: 'edit'; profile: MachineProfile | null; propose: boolean }
  | { kind: 'remove'; profile: MachineProfile }
  | { kind: 'team'; profile: MachineProfile }
  | { kind: 'proposal'; proposal: ProfileProposalView; current: MachineProfile | null };

export function MachineProfilesPage() {
  const viewer = useViewer();
  const leads = useAccountDirectorySnapshot().value?.projects.some((project) => project.viewerRole?.id === DEFAULT_PROJECT_ROLES.lead.id) ?? false;
  if (!viewer) return <Note>Loading who you are…</Note>;
  const refusal = whyAccount(viewer.accountRole, 'account.resources');
  return <MachineProfiles refusal={refusal} proposes={refusal !== null && leads} viewer={viewer} />;
}

/** Whether `profile`'s current version is the one approved for team machines. */
export function teamApproved(view: MachineProfilesView, profile: MachineProfile): boolean {
  return view.teamApprovals.some((approval) => approval.profileId === profile.id && approval.hash === profile.versions[0]?.hash);
}

/** `refusal`: why the viewer can't change the library or decide proposals (null: they can). `proposes`: the viewer
 * leads a project, so they propose profiles and versions instead. `viewer`: who decides on machines (null: no one). */
export function MachineProfiles({ refusal, proposes = false, viewer = null }: { refusal: string | null; proposes?: boolean; viewer?: ProfileDecider | null }) {
  const [view, setView] = useState<MachineProfilesView | null>(null);
  const [machines, setMachines] = useState<readonly DecisionMachine[]>([]);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const load = async (): Promise<void> => {
    const [profiles, machines, people] = await Promise.all([rpcClient.machine.profiles.list({}), rpcClient.machines({}), rpcClient.people.list({})]);
    if (profiles.status === 'error') { setError(refusalOf(profiles.error, 'Read the machine profiles')); return; }
    setView(profiles.value);
    if (machines.status === 'ok') setMachines(machines.value.map((machine) => ({ id: machine.id, label: machine.label, owner: machine.owner ?? null })));
    if (people.status === 'ok') setNames(new Map(people.value.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId])));
    setError(null);
  };
  useEffect(() => { void load(); }, []);
  const nameOf = (principalId: string): string => names.get(principalId) ?? principalId;
  const proposals = view?.proposals ?? [];
  const waiting = proposals.filter((proposal) => proposal.status === 'open');
  return <div className="flex flex-col gap-8">
    <Section title="Library" scope="Team"
      description="A project's Environment names the profiles its work needs. Their checks run when a machine attaches to one of its workspaces, and placement prefers machines whose checks of the current version passed and where it is approved. A team machine runs a profile's checks and setup only for the version approved for team machines: an Owner's or Admin's save approves it, with their passkey, and so does approving a Lead's proposal. A personal machine runs them only for the version its owner approved there, and no machine runs a profile declined there. Nothing runs teardown yet. A new version clears every machine's readiness for the profile until its checks run again."
      readOnly={proposes ? null : refusal}
      actions={proposes
        ? <Button variant="primary" size="compact" leadingIcon={glyph(Plus)} onClick={() => setDialog({ kind: 'edit', profile: null, propose: true })}>Propose a profile</Button>
        : refusal ? null : <Button variant="primary" size="compact" leadingIcon={glyph(Plus)} onClick={() => setDialog({ kind: 'edit', profile: null, propose: false })}>New profile</Button>}>
      {error ? <FlowError>{error}</FlowError> : null}
      {view === null ? error ? null : <Hint>Loading machine profiles…</Hint>
        : view.profiles.length === 0 ? <Hint>No machine profile yet.</Hint>
          : <Rows label="Machine profiles">{view.profiles.map((profile, index) => {
            const version = profile.versions[0]!;
            const readiness = view.readiness.filter((entry) => entry.profileId === profile.id && entry.versionHash === version.hash);
            // Ready: its checks passed there and the version is approved there.
            const ready = readiness.filter((entry) => entry.state === 'ready' && profileOnMachine(view, machines.find((machine) => machine.id === entry.machineId) ?? { id: entry.machineId, owner: null }, profile).state === 'approved').length;
            const approved = teamApproved(view, profile);
            return <Row key={profile.id} index={index}
              title={<span data-profile={profile.id} className="flex flex-wrap items-center gap-2">{profile.name}<Pill>Version {version.n}</Pill>
                {approved ? <Pill tone="blue">Approved for team machines</Pill> : <Pill tone="amber">Not approved for team machines</Pill>}
                {profile.image ? <Pill tone="violet">{profile.image}</Pill> : null}</span>}
              description={`${profile.summary ? `${profile.summary} · ` : ''}${ready === 1 ? 'Ready on 1 machine' : `Ready on ${ready} machines`}`}
              extra={open === profile.id ? <ProfileDetail profile={profile} view={view} machines={machines} viewer={viewer} nameOf={nameOf} onSaved={setView} /> : undefined}>
              <Button variant="ghost" size="compact" onClick={() => setOpen(open === profile.id ? null : profile.id)}>{open === profile.id ? 'Hide' : 'Show'}</Button>
              {approved || refusal !== null ? null : <Button variant="secondary" size="compact" onClick={() => setDialog({ kind: 'team', profile })}>Approve for team machines</Button>}
              {proposes
                ? <Button variant="ghost" size="compact" onClick={() => setDialog({ kind: 'edit', profile, propose: true })}>Propose a version</Button>
                : refusal ? null : <Button variant="ghost" size="compact" onClick={() => setDialog({ kind: 'edit', profile, propose: false })}>New version</Button>}
              {proposes || refusal ? null : <Button variant="ghost" size="compact" leadingIcon={glyph(Trash01)} aria-label={`Remove ${profile.name}`} onClick={() => setDialog({ kind: 'remove', profile })} />}
            </Row>;
          })}</Rows>}
    </Section>
    <Section title="Proposals" scope="Team"
      description="Profiles and versions a project's Lead proposed. An Owner or Admin approves one with their passkey, which saves it as the next version, by its proposer, and approves it for team machines; or declines it with a reason the proposer is told.">
      {view === null ? null : proposals.length === 0 ? <Hint>No proposal yet.</Hint>
        : <Rows label="Proposals">{[...waiting, ...proposals.filter((proposal) => proposal.status !== 'open')].map((proposal, index) => {
          const current = proposal.input.profileId === null ? undefined : view.profiles.find((profile) => profile.id === proposal.input.profileId);
          const stale = proposal.status === 'open' && profileProposalStale(proposal, current?.versions[0]?.n ?? null);
          return <Row key={proposal.id} index={index}
            title={<span data-proposal={proposal.id} className="flex flex-wrap items-center gap-2">{proposal.input.name}
              <Pill>{proposal.input.base === null ? 'New profile' : `Against version ${proposal.input.base}`}</Pill>
              {proposal.status === 'open' ? <Pill tone="amber">Waiting</Pill> : proposal.status === 'approved' ? <Pill tone="blue">Approved</Pill> : <Pill>Declined</Pill>}</span>}
            description={[
              `Proposed by ${nameOf(proposal.by)}`, proposal.input.note || null,
              stale && current ? `Version ${current.versions[0]?.n} is current: it is reviewed against that version` : null,
              proposal.status === 'approved' ? `Approved by ${nameOf(proposal.decidedBy)}` : null,
              proposal.status === 'declined' ? `Declined by ${nameOf(proposal.decidedBy)}: ${proposal.reason}` : null,
            ].filter(Boolean).join(' · ')}>
            {proposal.status === 'open' && refusal === null ? <Button variant="secondary" size="compact" onClick={() => setDialog({ kind: 'proposal', proposal, current: current ?? null })}>Review</Button> : null}
          </Row>;
        })}</Rows>}
    </Section>
    {dialog?.kind === 'edit' ? <ProfileEditor profile={dialog.profile} propose={dialog.propose} onSaved={setView} onClose={() => { setDialog(null); void load(); }} /> : null}
    {dialog?.kind === 'remove' ? <RemoveProfileDialog profile={dialog.profile} onSaved={setView} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'team' ? <TeamApproveFlow profile={dialog.profile} onSaved={setView} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'proposal' ? <ProposalFlow proposal={dialog.proposal} current={dialog.current} proposer={nameOf(dialog.proposal.by)} onSaved={setView} onClose={() => setDialog(null)} /> : null}
  </div>;
}

function Code({ title, body }: { title: string; body: string }) {
  return <div className="flex flex-col gap-1">
    <span className="text-caption font-medium text-foreground">{title}</span>
    {body.trim() ? <pre className="overflow-x-auto rounded-lg bg-muted px-3 py-2 font-mono text-caption">{body}</pre> : <Hint>None.</Hint>}
  </div>;
}

function Checks({ checks }: { checks: readonly ProfileCheck[] }) {
  return <div className="flex flex-col gap-1">
    <span className="text-caption font-medium text-foreground">Checks</span>
    <ul className="flex flex-col gap-1">{checks.map((check) => <li key={check.label} className="text-caption">
      <span className="font-medium">{check.label}</span>: <code className="font-mono">{check.command}</code>{check.install ? <span className="text-muted-foreground"> · install: <code className="font-mono">{check.install}</code></span> : null}
    </li>)}</ul>
  </div>;
}

/** A profile's current version and each machine's state for it: its last checks and whether the version is approved
 * there, with the viewer's decisions. */
function ProfileDetail({ profile, view, machines, viewer, nameOf, onSaved }: { profile: MachineProfile; view: MachineProfilesView; machines: readonly DecisionMachine[]; viewer: ProfileDecider | null; nameOf(principalId: string): string; onSaved(view: MachineProfilesView): void }) {
  const version = profile.versions[0]!;
  return <div className="flex flex-col gap-3" data-profile-detail={profile.id}>
    <Checks checks={version.checks} />
    <Code title={`Setup (version ${version.n})`} body={version.setup} />
    <Code title="Teardown" body={version.teardown} />
    <div className="flex flex-col gap-1">
      <span className="text-caption font-medium text-foreground">Machines</span>
      {machines.length ? <ul className="flex flex-col gap-1.5">{machines.map((machine) => {
        const entry = view.readiness.find((item) => item.machineId === machine.id && item.profileId === profile.id && item.versionHash === version.hash);
        return <li key={machine.id} data-machine={machine.id} className="flex flex-wrap items-center gap-2 text-caption">
          <span className="font-medium text-foreground">{machine.label}</span>
          <Pill tone={entry?.state === 'ready' ? 'blue' : entry?.state === 'missing' ? 'amber' : 'gray'}>{readinessText(entry)}</Pill>
          <ProfileOnMachine view={view} machine={machine} profile={profile} viewer={viewer} nameOf={nameOf} onSaved={onSaved} />
        </li>;
      })}</ul> : <Hint>The team has no machine yet.</Hint>}
    </div>
    <div className="flex flex-col gap-1">
      <span className="text-caption font-medium text-foreground">Versions</span>
      <ul className="flex flex-col gap-0.5 text-caption text-muted-foreground">{profile.versions.map((entry) => <li key={entry.n}>Version {entry.n} · {entry.note} · {nameOf(entry.by)} · {new Date(entry.at).toLocaleDateString()}</li>)}</ul>
    </div>
  </div>;
}

function TextBlock({ label, value, onChange, placeholder }: { label: string; value: string; onChange(value: string): void; placeholder: string }) {
  return <label className="flex flex-col gap-1.5">
    <span className="text-caption font-medium text-foreground">{label}</span>
    <textarea aria-label={label} value={value} rows={4} placeholder={placeholder} onChange={(event) => onChange(event.target.value)}
      className="w-full resize-y rounded-lg bg-background px-3 py-2 font-mono text-caption shadow-[inset_0_0_0_1px_var(--border)] focus:outline-none" />
  </label>;
}

/** A new profile (`profile` null) or a new version of one. An Owner's or Admin's save goes on to a passkey step, which
 * approves the version for team machines; a Lead's (`propose`) is sent as a proposal. */
function ProfileEditor({ profile, propose, onSaved, onClose }: { profile: MachineProfile | null; propose: boolean; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  const version = profile?.versions[0];
  const [name, setName] = useState(profile?.name ?? '');
  const [summary, setSummary] = useState(profile?.summary ?? '');
  const [image, setImage] = useState(profile?.image ?? '');
  const [checks, setChecks] = useState<readonly ProfileCheck[]>(version?.checks ?? [{ label: '', command: '', install: '' }]);
  const [setup, setSetup] = useState(version?.setup ?? '');
  const [teardown, setTeardown] = useState(version?.teardown ?? '');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // The save the passkey confirms, with its content hash; null while editing.
  const [confirming, setConfirming] = useState<Record<string, unknown> & { hash: string } | null>(null);
  const check = (index: number, field: keyof ProfileCheck) => (value: string): void => { setChecks(checks.map((entry, at) => at === index ? { ...entry, [field]: value } : entry)); setError(null); };
  const content = { name, summary, image: image.trim() || null, note, checks: [...checks], setup, teardown };
  const operation = propose ? profile ? `Propose a version of ${profile.name}` : 'Propose the profile' : profile ? `Save a version of ${profile.name}` : 'Create the profile';
  const confirmed = useConfirmedChange(confirming === null || saved ? null : procedureStepUp('machine.profiles.save', confirming)?.action ?? null, async (proof) => {
    if (confirming === null) return null;
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).machine.profiles.save({ ...content, ...(profile ? { id: profile.id, expected: version?.n } : {}), hash: confirming.hash });
    if (result.status === 'error') return refusalOf(result.error, operation);
    onSaved(result.value);
    setSaved(true);
    return null;
  });
  const next = async (): Promise<void> => {
    if (!name.trim()) { setError('Name the profile.'); return; }
    if (checks.some((entry) => !entry.label.trim() || !entry.command.trim())) { setError('Every check needs a label and a command.'); return; }
    const hash = await machineProfileHash({ checks: [...checks], setup, teardown });
    if (!propose) { setConfirming({ ...content, ...(profile ? { id: profile.id } : {}), hash }); return; }
    setBusy(true);
    const result = await rpcClient.machine.profiles.propose({ ...content, profileId: profile?.id ?? null, base: version?.n ?? null });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, operation)); return; }
    onSaved(result.value);
    setSaved(true);
  };
  const title = propose ? profile ? `Propose a version of ${profile.name}` : 'Propose a machine profile' : profile ? `New version of ${profile.name}` : 'New machine profile';
  return <FlowDialog id="machine-profile" wide title={title} steps={propose ? undefined : ['Content', 'Confirm']} step={confirming === null ? 0 : 1} done={saved} onClose={onClose}
    description={saved ? undefined : propose ? `A proposal: it waits in the Needs you of the team's Owners and Admins, and one of them approves it${profile ? ` as the next version after version ${version?.n}` : ''} or declines it with a reason.`
      : profile ? `Version ${version?.n} stays in the history. New checks or scripts make version ${(version?.n ?? 0) + 1} and clear every machine's readiness for ${profile.name} until its checks run again.` : 'Checks say whether a machine has what this kind of work needs; setup installs it. Neither gets secrets.'}
    footer={saved ? <Button variant="primary" onClick={onClose}>Done</Button> : confirming !== null ? <>
      <Button variant="ghost" disabled={confirmed.busy} onClick={() => setConfirming(null)}>Back</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={confirmed.busy} disabled={confirmed.busy || !confirmed.ready} onClick={confirmed.confirm}>{profile ? 'Save with passkey' : 'Create with passkey'}</Button>
    </> : <>
      <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void next()}>{propose ? 'Propose' : 'Continue'}</Button>
    </>}>
    {saved ? <FlowSuccess title={propose ? 'Proposed' : profile ? `${name} saved` : `${name} created`}>{propose ? 'It’s listed under Proposals until an Owner or Admin approves or declines it.' : 'It is approved for team machines. A project uses it once its Environment names it.'}</FlowSuccess>
      : confirming !== null ? <>
        <Summary rows={[['Profile', name], ['Content hash', <code key="hash" className="font-mono">{confirming.hash.slice(0, 19)}…</code>]]} />
        <Hint>Saving approves this version for team machines: they run its checks and setup.</Hint>
        {confirmed.prompt}
        {confirmed.error ? <FlowError>{confirmed.error}</FlowError> : null}
      </> : <>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" value={name} onChange={(value) => { setName(value); setError(null); }} placeholder="Web" />
          <Field label="Summary" value={summary} onChange={setSummary} placeholder="bun, node 22, gh" />
        </div>
        <Field label="Cloud image (optional)" value={image} onChange={setImage} placeholder="registry.example.com/web:2026.11" hint="Shown with the profile for cloud machines that already have everything." />
        <div className="flex flex-col gap-2">
          <span className="text-caption font-medium text-foreground">Checks</span>
          {checks.map((entry, index) => <div key={index} data-check={index} className="grid gap-2 sm:grid-cols-[1fr_2fr_2fr_auto]">
            <Field label="Label" value={entry.label} onChange={check(index, 'label')} placeholder="bun" />
            <Field label="Command (exits 0 when present)" value={entry.command} onChange={check(index, 'command')} placeholder="bun --version" />
            <Field label="How to install" value={entry.install} onChange={check(index, 'install')} placeholder="curl -fsSL https://bun.sh/install | bash" />
            <Button variant="ghost" size="compact" aria-label={`Remove check ${index + 1}`} disabled={checks.length === 1} leadingIcon={glyph(Trash01)} onClick={() => setChecks(checks.filter((_, at) => at !== index))} />
          </div>)}
          <div><Button variant="ghost" size="compact" leadingIcon={glyph(Plus)} onClick={() => setChecks([...checks, { label: '', command: '', install: '' }])}>Add a check</Button></div>
        </div>
        <TextBlock label="Setup script" value={setup} onChange={(value) => { setSetup(value); setError(null); }} placeholder={'mise use -g node@22\ncurl -fsSL https://bun.sh/install | bash'} />
        <TextBlock label="Teardown script" value={teardown} onChange={setTeardown} placeholder="rm -rf ~/.bun/install/cache" />
        {profile || propose ? <Field label="What changed" value={note} onChange={setNote} placeholder="bun 1.3" /> : null}
        {error ? <FlowError>{error}</FlowError> : null}
      </>}
  </FlowDialog>;
}

/** Approves a profile's current version, saved before saves approved it, for team machines with a passkey. */
function TeamApproveFlow({ profile, onSaved, onClose }: { profile: MachineProfile; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  const version = profile.versions[0]!;
  const input = { id: profile.id, hash: version.hash };
  const [done, setDone] = useState(false);
  const approve = useConfirmedChange(done ? null : procedureStepUp('machine.profiles.approveForTeam', input)?.action ?? null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).machine.profiles.approveForTeam(input);
    if (result.status === 'error') return refusalOf(result.error, `Approve ${profile.name} for team machines`);
    onSaved(result.value);
    setDone(true);
    return null;
  });
  return <FlowDialog id="machine-profile-team-approve" wide title={`Approve ${profile.name} version ${version.n} for team machines`} done={done} onClose={onClose}
    description={done ? undefined : 'Team machines run this version\'s checks and setup from then on. A later version needs approval again.'}
    footer={done ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      <Button variant="ghost" disabled={approve.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={approve.busy} disabled={approve.busy || !approve.ready} onClick={approve.confirm}>Approve with passkey</Button>
    </>}>
    {done ? <FlowSuccess title={`${profile.name} version ${version.n} is approved for team machines`}>Recorded in the audit log.</FlowSuccess> : <>
      <VersionContent version={version} />
      {approve.prompt}
      {approve.error ? <FlowError>{approve.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

function VersionContent({ version, title }: { version: Pick<MachineProfileVersion, 'checks' | 'setup' | 'teardown'>; title?: string }) {
  return <div className="flex flex-col gap-3">
    {title ? <span className="text-caption font-medium text-foreground">{title}</span> : null}
    <Checks checks={version.checks} />
    <Code title="Setup" body={version.setup} />
    <Code title="Teardown" body={version.teardown} />
  </div>;
}

/** An Owner's or Admin's review of an open proposal: approve it with a passkey against the current version, or decline
 * it with a reason. */
function ProposalFlow({ proposal, current, proposer, onSaved, onClose }: { proposal: ProfileProposalView; current: MachineProfile | null; proposer: string; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  const currentVersion = current?.versions[0] ?? null;
  const against = currentVersion?.n ?? null;
  const stale = profileProposalStale(proposal, against);
  const input = { proposalId: proposal.id, hash: proposal.hash, against };
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const [declineError, setDeclineError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<'approved' | 'declined' | null>(null);
  const approve = useConfirmedChange(done !== null || declining ? null : procedureStepUp('machine.profiles.approve', input)?.action ?? null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).machine.profiles.approve(input);
    if (result.status === 'error') return refusalOf(result.error, `Approve the proposal of ${proposal.input.name}`);
    onSaved(result.value);
    setDone('approved');
    return null;
  });
  const decline = async (): Promise<void> => {
    if (!reason.trim()) { setDeclineError(`Say why, in a line: ${proposer} is told.`); return; }
    setBusy(true);
    const result = await rpcClient.machine.profiles.decline({ proposalId: proposal.id, reason: reason.trim() });
    setBusy(false);
    if (result.status === 'error') { setDeclineError(refusalOf(result.error, `Decline the proposal of ${proposal.input.name}`)); return; }
    onSaved(result.value);
    setDone('declined');
  };
  const next = proposal.input.profileId === null ? 1 : (against ?? 0) + 1;
  return <FlowDialog id="machine-profile-proposal" wide title={proposal.input.profileId === null ? `Proposed profile ${proposal.input.name}` : `Proposed version of ${proposal.input.name}`} done={done !== null} onClose={onClose}
    description={done !== null ? undefined : `${proposer} proposed it${proposal.input.base === null ? '' : ` against version ${proposal.input.base}`}${proposal.input.note ? `: “${proposal.input.note}”` : ''}.`}
    footer={done !== null ? <Button variant="primary" onClick={onClose}>Done</Button> : declining ? <>
      <Button variant="ghost" disabled={busy} onClick={() => { setDeclining(false); setDeclineError(null); }}>Back</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void decline()}>Decline</Button>
    </> : <>
      <Button variant="ghost" disabled={approve.busy} onClick={() => setDeclining(true)}>Decline…</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={approve.busy} disabled={approve.busy || !approve.ready} onClick={approve.confirm}>{stale ? `Approve against version ${against}` : 'Approve with passkey'}</Button>
    </>}>
    {done === 'approved' ? <FlowSuccess title={`Saved as version ${next} of ${proposal.input.name}`}>Saved as {proposer}'s version and approved for team machines. Recorded in the audit log.</FlowSuccess>
      : done === 'declined' ? <FlowSuccess title="Declined">{proposer} is told why. Recorded in the audit log.</FlowSuccess>
        : declining ? <>
          <Field label="Why decline it" value={reason} onChange={(value) => { setReason(value); setDeclineError(null); }} placeholder="Every project still needs bun" />
          {declineError ? <FlowError>{declineError}</FlowError> : null}
        </> : <>
          {stale && currentVersion ? <Hint>Version {currentVersion.n} was saved after this was proposed. Approving saves it as version {next}, replacing version {currentVersion.n}'s content: compare them below.</Hint> : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <VersionContent version={proposal.input} title="Proposed" />
            {currentVersion ? <VersionContent version={currentVersion} title={`Version ${currentVersion.n} (current)`} /> : <Hint>A new profile: there is no current version.</Hint>}
          </div>
          <Hint>Approving saves it as version {next}, by {proposer}, and approves it for team machines: they run its checks and setup.</Hint>
          {approve.prompt}
          {approve.error ? <FlowError>{approve.error}</FlowError> : null}
        </>}
  </FlowDialog>;
}

function RemoveProfileDialog({ profile, onSaved, onClose }: { profile: MachineProfile; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const remove = async (): Promise<void> => {
    setBusy(true);
    const result = await rpcClient.machine.profiles.remove({ id: profile.id });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, `Remove ${profile.name}`)); return; }
    onSaved(result.value);
    onClose();
  };
  return <FlowDialog id="remove-machine-profile" title={`Remove ${profile.name}?`} onClose={onClose}
    description={`Its versions, every machine's readiness, its team approval and the proposals of new versions go with it. A project whose Environment names ${profile.name} keeps the name, and its workspaces run nothing for it.`}
    footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void remove()}>Remove</Button></>}>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
